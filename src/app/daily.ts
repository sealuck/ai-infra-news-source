import { paperTopic } from './paper-topic.js';
import { printedAuthorNames } from '../collectors/paper-pdf.js';
import assert from 'node:assert/strict';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { hash, readJson } from '../core/json.js';
import { issueWindow } from '../core/time.js';
import { root, transaction } from '../db/connection.js';
import { scanDaily, type Sources } from '../collectors/daily.js';
import { acknowledgeSupplements, appendSupplements, finishCollection, recoveryState } from './collection-retry.js';
import { importDigests } from './import-digests.js';
import { recordEditionCoverage } from './edition-coverage.js';
import { recordId, recordSection, type Collection, type RevisionDecision, type SourceRecord } from './publication.js';
import { assertChineseNews, eventLink, groupNews, newsPolicy, screenNews } from './news-policy.js';
import { newsTitle } from '../core/news-title.js';
import { dailyPaperMatch, loadPaperInterests, paperInterestHash, resolvePaperTracking } from './paper-interests.js';
import { paperReviewCatalog, validatePaperReviews, type PaperReviewInput } from './paper-review.js';
import { watchCatalog } from './watch-settings.js';
import { trackedRepositories } from './repository-tracking.js';
import { effectivePaperCategories } from './paper-subscriptions.js';
import { paperDecisionWriter, reviewedPaper } from './paper-decisions.js';
import { revisionCheck, revisionConflict } from './paper-exclusions.js';
import { trackedRepository } from '../core/paper-code.js';
import { quotedSocialSources } from './social-sources.js';
import { createPaperEvidenceValidator } from './paper-evidence.js';
import { savePaperSignature, type PaperByline } from './paper-reading.js';
import { verifiedPaperAwards } from './paper-credits.js';

interface DailyManifest {
  schemaVersion: 1;
  recoveryOf?: string;
  window: ReturnType<typeof issueWindow>;
  collection: Collection;
}

interface Selection {
  primary: string;
  references?: string[];
  eventKind: RevisionDecision['eventKind'];
  eventId?: string;
  newContribution?: string;
  topicId: string;
  title: string;
  reasonToRead: string;
  summary: Record<string, unknown>;
}

export function configuredSources(db?: DatabaseSync): Sources {
  const seed = watchCatalog(db);
  const queries = readJson(join(root, 'config', 'queries.json')) as {
    daily: Pick<Sources, 'mirrors' | 'feeds'>;
  };
  const enabled = new Set(seed.targets.filter(target => target.trackingEnabled).map(target => target.id));
  const base = seed.identifiers.filter(item => enabled.has(item.targetId));
  const identities = (namespace: string) => [...new Map(base.filter(item => item.namespace === namespace)
    .map(item => [item.value.toLowerCase(), item.value])).values()];
  const interests = loadPaperInterests(db);
  const tracking = trackedRepositories(db, true);
  const pausedPages = new Set(watchCatalog().identifiers
    .filter(item => item.namespace !== 'github-repo' && !enabled.has(item.targetId)).map(item => item.sourceUrl.replace(/\/$/, '')));
  for (const item of tracking) {
    const repo = trackedRepository(item.repository);
    if (repo && !item.enabled) pausedPages.add(repo.url);
  }
  // Keep the configured policy snapshot intact for publication hash checks.
  const paperTracking = resolvePaperTracking(interests, seed);
  paperTracking.pages = interests.channels.links.pages.filter(page => !pausedPages.has(page.replace(/\/$/, '')));
  const added = new Set(seed.targets.filter(target => target.added).map(target => target.id));
  for (const item of base.filter(item => added.has(item.targetId))) {
    if (item.namespace === 'x') paperTracking.linkScopes.push({ source: 'x', scope: item.value.toLowerCase() });
  }
  const activeRepositories = tracking.flatMap(item => {
    const repo = trackedRepository(item.repository);
    return item.enabled && repo ? [{ ...repo, trackPullRequests: item.trackPullRequests }] : [];
  });
  const github = activeRepositories.filter(repo => repo.provider === 'github');
  const gitcode = activeRepositories.filter(repo => repo.provider === 'gitcode');
  const relatedTargets = new Set([...added, ...interests.channels.links.targetIds, ...interests.channels.authors.targetIds]);
  const previousTargets = new Map(seed.identifiers.filter(item => item.namespace === 'github-repo')
    .map(item => [item.value.toLowerCase(), item.targetId]));
  paperTracking.linkScopes = paperTracking.linkScopes.filter(scope => scope.source !== 'github-pr' && scope.source !== 'github-release');
  for (const item of activeRepositories) {
    const scope = item.key.toLowerCase();
    const target = previousTargets.get(scope);
    if (!target || relatedTargets.has(target)) {
      paperTracking.linkScopes.push({ source: item.provider + '-release', scope });
      if (item.trackPullRequests) paperTracking.linkScopes.push({ source: item.provider + '-pr', scope });
    }
  }
  return { mirrors: queries.daily.mirrors, feeds: queries.daily.feeds,
    repositories: github.filter(item => item.trackPullRequests).map(item => item.key),
    releaseRepositories: github.map(item => item.key),
    ...(gitcode.length ? { gitcodeRepositories: gitcode.map(item => ({ repository: item.key, trackPullRequests: item.trackPullRequests })) } : {}),
    paperCategories: effectivePaperCategories(db, interests), accounts: identities('x'),
    paperAuthors: [], categories: [], paperTracking };
}

export function dailyCollectionConfig(issue: string, db: DatabaseSync) {
  const config = { schemaVersion: 1, window: issueWindow(issue), policyHash: newsPolicy.hash, sources: configuredSources(db) };
  return { ...config, configHash: hash(config) };
}

export function readDailyCollectionConfig(issue: string, value: unknown) {
  const { configHash, ...config } = value as ReturnType<typeof dailyCollectionConfig>;
  assert(config.schemaVersion === 1 && hash(config) === configHash, 'Invalid collection config hash');
  assert.deepEqual(config.window, issueWindow(issue), 'Collection config is for a different issue window');
  assert.equal(config.policyHash, newsPolicy.hash, 'Collection config requires a matching news policy version');
  assert(config.sources?.paperTracking?.interests, 'Collection config is missing paper interests');
  return { configHash, sources: config.sources };
}

export function createDailyManifest(window: DailyManifest['window'], batch: Pick<Collection, 'coverage' | 'metrics'> & { records: SourceRecord[] },
  recoveryOf?: string) {
  const raw = [...new Map(batch.records.map(record => [recordId(record), record])).entries()];
  const records = raw.sort(([left], [right]) => left.localeCompare(right)).map(([alias, record]) => ({ alias, record }));
  const coverage = batch.coverage.sort((left, right) => left.source.localeCompare(right.source) || left.scope.localeCompare(right.scope));
  const manifest: DailyManifest = { schemaVersion: 1, window, collection: { observedAt: new Date().toISOString(), records, coverage,
    ...(batch.metrics ? { metrics: batch.metrics } : {}) }, ...(recoveryOf && { recoveryOf }) };
  return { ...manifest, manifestHash: hash(manifest) };
}

export async function collectDaily(issue: string, output: string, limit: number, sources: Sources, db: DatabaseSync) {
  const window = issueWindow(issue);
  assert(Date.parse(window.until) <= Date.now(), 'The issue window has not closed');
  assert(Number.isInteger(limit) && limit >= 1 && limit <= 200, 'Expected 1–200 papers per page');
  const state = recoveryState(db);
  if (sources.paperTracking) state.reviewed = reviewedPaper(db, sources.paperTracking.interests, issue);
  const batch = await scanDaily(sources, window, limit, undefined, state);
  const retry = finishCollection(db, issue, sources, batch, state);
  if (retry) batch.coverage.push({ source: 'retry', scope: issue, status: 'partial', note: retry, error: null, cursor: null });
  const data = createDailyManifest(window, batch);
  await mkdir(dirname(output), { recursive: true });
  const temp = output + '.' + randomUUID() + '.tmp';
  await writeFile(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
  await rename(temp, output);
  const reviewOutput = join(dirname(output), 'daily-review-' + issue + '.json');
  const reviewTemp = reviewOutput + '.' + randomUUID() + '.tmp';
  await writeFile(reviewTemp, JSON.stringify(reviewDaily(data, null, undefined, sources.paperTracking?.interests), null, 2) + '\n', { flag: 'wx' });
  await rename(reviewTemp, reviewOutput);
  return { output, reviewOutput, policy: newsPolicy, manifestHash: data.manifestHash, issue, records: data.collection.records.length, retry,
    metrics: data.collection.metrics, notices: reviewDailyNotices(data.collection),
    coverage: data.collection.coverage.reduce<Record<string, number>>((counts, scope) => {
      counts[scope.status] = (counts[scope.status] ?? 0) + 1;
      return counts;
    }, {}) };
}

export function readManifest(value: unknown) {
  const { manifestHash, ...manifest } = value as DailyManifest & { manifestHash: string };
  assert(manifest.schemaVersion === 1 && hash(manifest) === manifestHash, 'Invalid daily manifest hash');
  const window = issueWindow(manifest.window.issue);
  assert.deepEqual(manifest.window, window, 'Manifest window does not match issue');
  return { manifestHash, window, collection: manifest.collection, recoveryOf: manifest.recoveryOf };
}

function alreadyIssued(db: DatabaseSync, until: string) {
  return !!db.prepare("SELECT 1 FROM daily_report WHERE time_zone='Asia/Shanghai' AND cutoff_utc >= ? LIMIT 1").get(until);
}

// Only retry a completed zero-selection review. An in-progress first review
// and an already published edition keep their original evidence snapshots.
export function recoverDaily(db: DatabaseSync, value: unknown, sources = configuredSources(db)) {
  const { window, collection, manifestHash: recoveryOf } = readManifest(value);
  if (alreadyIssued(db, window.until)) return { status: 'published' as const };
  if (!db.prepare('SELECT 1 FROM edition_coverage WHERE issue_date=? AND manifest_hash=? AND unselected=1')
    .get(window.issue, recoveryOf)) return { status: 'not-reviewed' as const };
  const batch = { records: collection.records.map(item => item.record),
    coverage: collection.coverage.filter(c => c.source !== 'retry'), metrics: collection.metrics };
  const added = appendSupplements(db, window.issue, sources, batch, true);
  if (!added) return { status: 'no-new-evidence' as const };
  return { status: 'ready' as const, added, manifest: createDailyManifest(window, batch, recoveryOf) };
}

export async function verifyDailyReleases(value: unknown, releaseUrls: string[], db: DatabaseSync) {
  assert(releaseUrls.length && releaseUrls.length <= 8 && releaseUrls.every(link =>
    /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/releases\/tag\/[\w.%+~-]+$/i.test(link)), 'Pass 1–8 concrete GitHub Release URLs');
  const { window, collection } = readManifest(value);
  const existing = new Set(collection.records.filter(item => item.record.source === 'github-release').map(item => item.record.url));
  const pending = releaseUrls.filter(url => !existing.has(url));
  if (!pending.length) return { manifest: value, verified: 0, checked: 0 };
  const state = recoveryState(db);
  const batch = await scanDaily({ repositories: [], accounts: [], mirrors: [], categories: [], paperAuthors: [],
    feeds: [], releaseUrls: pending }, window, 1, undefined, state);
  const retry = finishCollection(db, window.issue, configuredSources(db), batch, state, false);
  const prior = collection.metrics;
  const totals = (left: Record<string, number>, right: Record<string, number>) => {
    const result = { ...left };
    for (const [host, count] of Object.entries(right)) result[host] = (result[host] ?? 0) + count;
    return result;
  };
  const coverage = new Map([...collection.coverage, ...batch.coverage].map(row => [row.source + ':' + row.scope, row]));
  const manifest = createDailyManifest(window, { records: [...collection.records.map(item => item.record), ...batch.records],
    coverage: [...coverage.values()],
    metrics: prior ? { seconds: prior.seconds + batch.metrics.seconds, requests: totals(prior.requests, batch.metrics.requests),
      retries: totals(prior.retries, batch.metrics.retries) } : undefined });
  return { manifest, verified: batch.records.length, checked: pending.length, metrics: batch.metrics, retry };
}

const candidateFixture = 'daily-candidates';

export function registerDailyCandidates(db: DatabaseSync, value: unknown) {
  const { manifestHash, window, collection } = readManifest(value);
  const run = candidateFixture + ':' + window.issue;
  const manifest: DailyManifest = { schemaVersion: 1, window, collection };
  return transaction(db, () => {
    db.prepare('INSERT INTO run VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING')
      .run(run, candidateFixture, window.issue, window.timeZone, window.from, window.until);
    const row = db.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM evidence_manifest WHERE run_id = ?').get(run);
    const saved = db.prepare('INSERT INTO evidence_manifest VALUES (?, ?, ?, ?) ON CONFLICT(run_id, manifest_hash) DO NOTHING')
      .run(run, Number(row?.version) + 1, manifestHash, JSON.stringify(manifest));
    recordEditionCoverage(db, { issue: window.issue, manifestHash, collection });
    return { issue: window.issue, candidates: collection.records.length, added: Number(saved.changes) };
  });
}

export function candidateEditions(db: DatabaseSync) {
  return db.prepare('SELECT issue_date FROM run WHERE fixture_id = ? ORDER BY issue_date DESC').all(candidateFixture)
    .map(row => String(row.issue_date));
}

export function candidateCount(db: DatabaseSync, issue: string) {
  const row = db.prepare("SELECT json_array_length(payload_json, '$.collection.records') AS count FROM evidence_manifest WHERE run_id = ? ORDER BY version DESC LIMIT 1")
    .get(candidateFixture + ':' + issue);
  return row ? Number(row.count) : null;
}

export function candidateManifest(db: DatabaseSync, issue: string) {
  const row = db.prepare('SELECT payload_json FROM evidence_manifest WHERE run_id = ? ORDER BY version DESC LIMIT 1').get(candidateFixture + ':' + issue);
  return row ? JSON.parse(String(row.payload_json)) as DailyManifest : null;
}

const technicalSignal = /compiler|lowering|runtime|inference|serving|\b(?:GEMM|MoE|MLIR|NPU|TPU)\b|KV[ -]?cache|performance|speedup|throughput|latency|kernel|pipelining/i;
const releaseSignal = /benchmark|\[perf\]|\[feat\]|\b(?:launch|open.?source|release|fused|faster)\b/i;

function reviewDailyNotices(collection: Collection) {
  return collection.coverage.flatMap(({ source, scope, note }) => note ? [{ source, scope, note }] : []);
}

function editorialIndex<T extends { scope: string; signals: number; reply: boolean; title: string }>(
  rows: T[], limit: number, byScope: boolean,
) {
  rows.sort((a, b) => b.signals - a.signals || Number(a.reply) - Number(b.reply) || a.title.localeCompare(b.title));
  if (!byScope) return { candidates: rows.slice(0, limit), total: rows.length };
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const group = groups.get(row.scope) ?? [];
    group.push(row);
    groups.set(row.scope, group);
  }
  const candidates: T[] = [];
  for (let index = 0; candidates.length < limit && index < 3; index++) {
    for (const group of groups.values()) {
      const row = group[index];
      if (!row || candidates.length >= limit) continue;
      candidates.push(row);
    }
  }
  if (candidates.length < limit) {
    const shown = new Set(candidates);
    candidates.push(...rows.filter(row => !shown.has(row)).slice(0, limit - candidates.length));
  }
  const counts = new Map<string, number>();
  for (const row of candidates) counts.set(row.scope, (counts.get(row.scope) ?? 0) + 1);
  return { candidates, total: rows.length, scopes: [...groups].map(([scope, group]) => ({
    scope, total: group.length, shown: counts.get(scope) ?? 0,
  })) };
}

function classifyPapers(records: Collection['records'], interests: ReturnType<typeof loadPaperInterests>) {
  const matches = new Map<string, ReturnType<typeof dailyPaperMatch>>();
  const queue: PaperReviewInput[] = [];
  for (const { alias, record } of records) {
    if (record.source !== 'arxiv') continue;
    const text = { title: String(record.payload.title ?? ''), abstract: String(record.payload.abstract ?? '') };
    const match = dailyPaperMatch(text, interests);
    matches.set(alias, match);
    // A strict keyword hit is a retrieval decision, not a contribution verdict.
    if (interests.enabled && match.eligible) queue.push({ alias, ...text, topics: match.topics, terms: match.terms,
      ...(match.crossSentence.length && { crossSentence: match.crossSentence }) });
  }
  return { matches, queue };
}

export function reviewDaily(value: unknown, limit: number | null, scope?: string, paperInterests = loadPaperInterests()) {
  assert(limit === null || (Number.isInteger(limit) && limit > 0 && limit <= 1000), 'Expected 1–1000 candidates per source');
  const { manifestHash, window, collection } = readManifest(value);
  const filtered: { alias: string; title: string; rule: string; reason: string }[] = [];
  const eligible: Collection['records'] = [];
  const scoped = scope ? collection.records.filter(({ record }) => record.scope.toLowerCase().includes(scope.toLowerCase())) : collection.records;
  const { matches, queue: paperReviewQueue } = classifyPapers(scoped, paperInterests);
  const sources = new Map<string, { alias: string; scope: string; key: string; url: string;
    published: SourceRecord['published']; title: string; signals: number; reply: boolean; rules: string[] }[]>();
  for (const { alias, record } of scoped) {
    const title = String(record.payload.title || record.payload.text || record.externalId).replace(/\s+/g, ' ').slice(0, 220);
    const paperMatch = matches.get(alias);
    const screened = paperMatch ? { ...paperMatch, rule: paperInterests.enabled && paperMatch.eligible ? 'paper-needs-review'
      : paperMatch.eligible ? 'paper-in-scope' : 'paper-outside-interests' } : screenNews(record);
    if (!screened.eligible) {
      filtered.push({ alias, title, rule: screened.rule, reason: screened.reason });
      continue;
    }
    eligible.push({ alias, record });
    const signals = paperMatch?.score ?? Number(technicalSignal.test(title)) + Number(releaseSignal.test(title));
    const rows = sources.get(record.source) ?? [];
    rows.push({ alias, scope: record.scope, key: record.externalId, url: record.url, published: record.published,
      ...(paperMatch && { submitted: record.submitted, rssAnnouncement: record.payload.rssAnnouncement }),
      title, signals, reply: record.payload.reply === true,
      rules: paperMatch ? [screened.rule, ...paperMatch.topics, ...paperMatch.terms, paperMatch.reason] : [screened.rule] });
    sources.set(record.source, rows);
  }
  return { manifestHash, policy: newsPolicy, paperPolicy: { hash: paperInterestHash(paperInterests), topicRoots: paperInterests.topicRoots, snapshot: paperInterests },
    window, metrics: collection.metrics, filtered, paperReviewQueue, eventGroups: groupNews(eligible),
    gaps: collection.coverage.filter(scope => scope.status !== 'complete'),
    notices: reviewDailyNotices(collection),
    sources: Object.fromEntries([...sources.entries()].sort(([a], [b]) => a.localeCompare(b))
      .map(([source, rows]) => [source, editorialIndex(rows, limit ?? rows.length, source === 'github-pr' || source === 'gitcode-pr' || source === 'x')])) };
}

export function allowedPaperTopic(policy: ReturnType<typeof loadPaperInterests>, id: string) {
  return !policy.enabled || policy.topicRoots.some(root => id === root || id.startsWith(root + '/'));
}

export const outsidePaperTopics = 'Paper topic is outside configured interest roots';

export function prepareDailyPublication(db: DatabaseSync, value: unknown, decisions: unknown) {
  return publicationEntries(db, readManifest(value), decisions).entries;
}

function publicationEntries(db: DatabaseSync, manifest: ReturnType<typeof readManifest>, decisions: unknown) {
  const { manifestHash, window, collection } = manifest;
  const assessment = decisions as { schemaVersion: number; manifestHash: string; policyHash?: string; paperPolicyHash?: string; entries: Selection[]; paperReviews?: unknown; paperExclusions?: unknown };
  assert([1, 2].includes(assessment?.schemaVersion) && assessment.manifestHash === manifestHash && Array.isArray(assessment.entries),
    'Assessment must cite the current daily manifest');
  assert(!assessment.policyHash || assessment.policyHash === newsPolicy.hash, 'Assessment policy is outdated; rerun review-daily');
  const paperInterests = loadPaperInterests(db);
  assert(!assessment.paperPolicyHash || assessment.paperPolicyHash === paperInterestHash(paperInterests), 'Paper interests changed; rerun review-daily');
  const records = new Map(collection.records.map(item => [item.alias, item.record]));
  const { matches, queue } = classifyPapers(collection.records, paperInterests);
  const catalog = paperReviewCatalog(db, paperInterests);
  // Legacy assessments only reviewed weak matches. Every new automated
  // assessment covers all matches. Validate every supplied decision either way.
  const supplied = new Set(Array.isArray(assessment.paperReviews) ? assessment.paperReviews.map(r => r?.alias) : []);
  const fullReview = assessment.schemaVersion === 2 && !!assessment.paperPolicyHash;
  const checkRevision = fullReview && queue.length ? revisionCheck(db, window.until) : undefined;
  const reviewed = validatePaperReviews(queue.filter(p => fullReview || matches.get(p.alias)!.requiresReview || supplied.has(p.alias)),
    assessment.paperReviews ?? [], catalog);
  const validatePaper = createPaperEvidenceValidator(records.values());
  // A saved manifest may predate a change in tracking settings. Check the
  // current database before assessment and again when publishing the issue.
  const allowedPRs = new Set(trackedRepositories(db)
    .filter(repo => repo.enabled && repo.trackPullRequests)
    .map(repo => repo.repository.toLowerCase()));
  function checkPR(record: SourceRecord) {
    const link = new URL(record.url);
    const github = link.origin === 'https://github.com' && link.pathname.match(/^\/([^/]+\/[^/]+)\/pull\/\d+(?:\/|$)/i);
    const gitcode = link.origin === 'https://gitcode.com' && link.pathname.match(/^\/([^/]+\/[^/]+)\/merge_requests\/\d+(?:\/|$)/i);
    if (github || gitcode || record.source === 'github-pr' || record.source === 'gitcode-pr') {
      const key = github ? github[1] : gitcode ? 'https://gitcode.com/' + gitcode[1] : '';
      assert(key && key.toLowerCase() === record.scope.toLowerCase() && allowedPRs.has(key.toLowerCase()),
        '不能独立发布 PR，请核对仓库地址和当前「Release + PR」设置 ' + record.url);
    }
  }
  const primaryRecords = assessment.entries.map(entry => {
    const record = records.get(entry.primary);
    assert(record, 'Unknown or repeated primary evidence');
    return { alias: entry.primary, record };
  });
  assert(groupNews(primaryRecords).every(group => group.length === 1),
    'Duplicate or explicitly linked primary evidence; merge the sources into one selection');
  const used = new Set<string>();
  const events = new Set<string>();
  const primaryLinks = new Set<string>();
  const seed = watchCatalog(db);
  const identities = new Map(seed.identifiers.map(item => [item.namespace + ':' + item.value.toLowerCase(), item.targetId]));
  const kinds = new Map(seed.targets.map(target => [target.id, target.kind]));
  const entries = assessment.entries.map(entry => {
    const primary = records.get(entry.primary);
    assert(primary && !used.has(entry.primary), 'Unknown or repeated primary evidence');
    const screened = screenNews(primary);
    assert(screened.eligible, 'Primary evidence excluded by news policy: ' + screened.rule + ' (' + screened.reason + ')');
    checkPR(primary);
    const identity = eventLink(primary.url) ?? primary.url;
    assert(!primaryLinks.has(identity), 'Duplicate canonical primary evidence; merge these selections');
    primaryLinks.add(identity);
    used.add(entry.primary);
    assert(typeof entry.title === 'string' && entry.title.trim() && typeof entry.reasonToRead === 'string'
      && entry.reasonToRead.trim() && entry.summary && typeof entry.summary === 'object', 'Invalid editorial content');
    assert(['paper', 'release', 'technical_update'].includes(entry.eventKind), 'Unknown event kind');
    const section = recordSection(primary, window);
    assert(section !== 'future', 'Primary evidence falls after the cutoff');
    const references = [...new Set(entry.references ?? [])].filter(ref => ref !== entry.primary).map(alias => {
      const record = records.get(alias);
      assert(record && recordSection(record, window) !== 'future', 'Unknown or out-of-window reference: ' + alias);
      return record;
    });
    const eventId = entry.eventId ?? primary.source + ':' + primary.externalId;
    assert(!events.has(eventId), 'Duplicate event; merge its sources into one selection: ' + eventId);
    events.add(eventId);
    for (const reference of entry.references ?? []) {
      assert(!assessment.entries.some(other => other !== entry && other.primary === reference),
        'The same evidence cannot be both a standalone event and a reference; merge these selections');
    }
    if (primary.source === 'arxiv') {
      assert(entry.eventKind === 'paper' && eventId === 'arxiv:' + primary.externalId, 'Paper identity must match arXiv');
      assert(!checkRevision || checkRevision(primary, entry.summary.versionDelta, entry.newContribution), revisionConflict);
      const match = matches.get(entry.primary)!;
      assert(match.eligible, 'Paper is outside configured interests: ' + match.reason);
      if (match.requiresReview || reviewed.has(entry.primary)) assert(reviewed.get(entry.primary)?.verdict === 'direct', 'Paper lacks a positive contribution review');
      const reviewedTopic = reviewed.get(entry.primary)?.topicId;
      assert(!reviewedTopic || reviewedTopic === entry.topicId, '发布方向与论文复核结论不符');
      if (match.requiresReview && !reviewedTopic && assessment.schemaVersion === 2) {
        // Older assessments did not store topicId. They cannot authorize a switch.
        assert(catalog.some(d => d.id === entry.topicId && d.rules.some(r => match.topics.includes(r.id))),
          '跨方向发布需要明确的论文复核方向');
      }
      assert(allowedPaperTopic(paperInterests, entry.topicId), outsidePaperTopics);
    }
    const revisionKey = primary.source === 'arxiv' ? primary.revisionKey : '1';
    const matched = [primary, ...references].flatMap(record => {
      const namespace = record.source.startsWith('github-') ? 'github-repo' : record.source;
      const id = identities.get(namespace + ':' + record.scope.toLowerCase());
      return id ? [id] : [];
    });
    const targets = [...new Set(matched)].map((id): RevisionDecision['targets'][number] => {
      const kind = kinds.get(id);
      return { id, role: kind === 'person' ? 'author' : kind === 'project' ? 'project' : 'organization' };
    });
    const title = newsTitle(entry.title);
    assertChineseNews(title, entry.summary.digest);
    const summary = { ...entry.summary };
    const socialSources = quotedSocialSources([primary, ...references], summary.researchLinks);
    if (socialSources.length) summary.socialSources = socialSources;
    else delete summary.socialSources;
    if (entry.eventKind === 'paper') {
      summary.reviewDepth ??= 'brief';
      assert(summary.reviewDepth === 'brief' || summary.reviewDepth === 'full', 'Invalid paper reading depth');
      if (assessment.schemaVersion === 2) {
        const prefix = eventId + ' ';
        const chinese = (value: unknown) => typeof value === 'string' && /\p{Script=Han}/u.test(value);
        const original = primary.payload.abstract;
        const translation = summary.abstractTranslation;
        assert(typeof original === 'string' && original.trim() && typeof translation === 'string'
          && translation.trim().length <= 24_000 && chinese(translation), prefix + '需要对应此版本的完整中文摘要');
        assert(chinese(summary.authorBackground), prefix + '需要作者身份与代表作核验结论或具体证据缺口');
        const researchLinks = summary.researchLinks;
        assert(Array.isArray(researchLinks) && researchLinks.length > 0 && researchLinks.length <= 12,
          prefix + '需要作者或论文署名的核验来源');
        for (const link of researchLinks) {
          const url = typeof link?.url === 'string' && URL.parse(link.url);
          assert(typeof link?.label === 'string' && link.label.trim() && link.label.length <= 200
            && url && url.protocol === 'https:' && !url.username && !url.password, prefix + '核验来源需要名称和 HTTPS 地址');
        }
        const background = summary.background as { affiliations?: unknown } | undefined;
        assert(Array.isArray(background?.affiliations) && background.affiliations.every(name => typeof name === 'string' && name.trim()),
          prefix + '需要记录论文署名机构');
        assert(background.affiliations.length || /待核实|暂未核实|无法核实|未取得|未能核实/.test(String(summary.authorBackground)),
          prefix + '署名机构缺失时需要明确说明');
        assert(Array.isArray(primary.payload.authors) && primary.payload.authors.length > 0
          && primary.payload.authors.every(name => typeof name === 'string' && name.trim()), prefix + '原文证据缺少作者署名');
        for (const field of ['problem', 'approach']) assert(chinese(summary[field]), prefix + '需要中文问题和方法');
        assert(Array.isArray(summary.contributions) && summary.contributions.length && summary.contributions.every(chinese),
          prefix + '需要中文贡献说明');
        assert(Array.isArray(summary.results) && summary.results.length
          && summary.results.every(row => chinese(row?.result) && chinese(row?.conditions)), prefix + '需要结果及适用条件');
        // Ignore free-form model names. Recheck the signed row retained by
        // the collector against the original ordered names and PDF version.
        const pdf = summary.pdfByline as { url?: unknown; authorLine?: unknown } | undefined;
        const printed = pdf?.url === 'https://arxiv.org/pdf/' + primary.externalId + primary.revisionKey
          ? printedAuthorNames(primary.payload.authors, pdf.authorLine) : undefined;
        if (!printed) delete summary.pdfByline;
        summary.background = { ...background, authors: printed ?? primary.payload.authors };
        summary.abstractTranslation = { originalHash: hash(original), text: translation.trim() };
      }
      validatePaper(primary, summary.researchLinks, assessment.schemaVersion === 2);
    }
    if (typeof summary.authorBackground === 'string') summary.background = { ...(summary.background as object), notes: summary.authorBackground };
    const topicId = primary.source === 'arxiv'
      ? paperTopic(entry.topicId, primary.payload.title, primary.payload.abstract, new Set(catalog
        .filter(d => allowedPaperTopic(paperInterests, d.id))
        .map(d => d.id)))
      : entry.topicId;
    return { eventId, eventKind: entry.eventKind, revisionKey, topicId, title,
      reasonToRead: entry.reasonToRead, summary, primary, references, targets,
      reports: [{ issue: window.issue, section }] };
  });
  return { entries, saveDecisions: paperDecisionWriter(db, window.issue, manifestHash, paperInterests,
    collection.records, matches, catalog, reviewed, assessment.entries, assessment.paperExclusions ?? []) };
}

export function publishDaily(db: DatabaseSync, value: unknown, decisions: unknown) {
  const manifest = readManifest(value);
  const { entries, saveDecisions } = publicationEntries(db, manifest, decisions);
  const coverage = { issue: manifest.window.issue, manifestHash: manifest.manifestHash, collection: manifest.collection };
  return transaction(db, () => {
    if (manifest.recoveryOf && alreadyIssued(db, manifest.window.until)) {
      const prior = db.prepare('SELECT 1 FROM edition_coverage WHERE manifest_hash=? AND run_id IS NOT NULL').get(manifest.manifestHash);
      assert(prior, '本期或后续日报已发布，补采结果保留到下期');
    }
    saveDecisions();
    acknowledgeSupplements(db, manifest.window.issue, manifest.collection.records.map(r => r.alias), !!manifest.recoveryOf);
    if (!entries.length) {
      recordEditionCoverage(db, { ...coverage, unselected: true });
      return { issues: [], entriesInSource: 0, created: 0, linked: 0 };
    }
    const result = importDigests(db, { schemaVersion: 1, id: 'daily-collector', source: 'daily-collector', entries }, coverage);
    const signatures=(decisions as {paperSignatures?: {alias:string; signed:PaperByline}[]}).paperSignatures;
    if (result.created && signatures?.length) {
      const catalog=verifiedPaperAwards(db);
      for (const entry of entries) if (entry.eventKind==='paper') {
        const signed=signatures.find(s=>s.alias===recordId(entry.primary))?.signed;
        if (signed) savePaperSignature(db,entry.eventId,entry.revisionKey,signed,catalog);
      }
    }
    return result;
  });
}

// A published edition is immutable at the revision level. Append new events
// only. An alternative primary (e.g. a parent of an already cited reply)
// must not turn an existing story into a second card.
export function publishSupplement(db: DatabaseSync, value: unknown, decisions: unknown) {
  const manifest = readManifest(value);
  const { window, collection, manifestHash } = manifest;
  const draft = decisions as { entries: Selection[]; paperExclusions?: {alias: string; reason: string}[] };
  return transaction(db, () => {
    const issue = db.prepare("SELECT id,cutoff_utc FROM daily_report WHERE time_zone='Asia/Shanghai' ORDER BY cutoff_utc DESC LIMIT 1").get();
    assert(issue?.cutoff_utc === window.until, '本期已变更，保留补采结果供后续评审');
    if (db.prepare('SELECT 1 FROM edition_coverage WHERE manifest_hash=? AND (unselected=1 OR run_id IS NOT NULL)').get(manifestHash))
      return { issues: [] as string[], entriesInSource: 0, created: 0, linked: 0 };
    const issued = db.prepare(`SELECT d.event_id,r.revision_key,e.source_record_id FROM daily_report_item d
      JOIN event_revision r ON r.id=d.revision_id LEFT JOIN revision_evidence e ON e.revision_id=d.revision_id WHERE d.report_id=?`).all(issue.id);
    const sources = new Map(collection.records.map(item => [item.alias, item.record]));
    const alreadyUsed = new Set(issued.map(row => row.source_record_id));
    const exclusions = [...draft.paperExclusions ?? []];
    const entries = draft.entries.filter(entry => {
      const record = sources.get(entry.primary);
      assert(record, '补采条目缺少主来源');
      const paper = record.source === 'arxiv';
      const id = paper ? 'arxiv:' + record.externalId : entry.eventId ?? record.source + ':' + record.externalId;
      const existing = issued.find(row => row.event_id === id);
      if (!existing && !alreadyUsed.has(entry.primary)) return true;
      if (paper) exclusions.push({ alias: entry.primary, reason: existing
        ? '本期已有同一论文的 ' + existing.revision_key + '，保留已发布版本。' : '本期已引用该版本。' });
      return false;
    });
    const result = publishDaily(db, value, { ...draft, entries, paperExclusions: exclusions });
    acknowledgeSupplements(db, window.issue, collection.records.map(item => item.alias), true);
    return result;
  });
}

