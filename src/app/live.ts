import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { hash, parseJson, readJson } from '../core/json.js';
import { issueWindow, sectionFor } from '../core/time.js';
import { discover, fetchPaper, type DiscoveryInput } from '../collectors/arxiv.js';
import { loadPaperInterests, matchPaperInterest } from './paper-interests.js';
import type { VerifiedAuthor } from '../collectors/author-profile.js';
import { root, transaction } from '../db/connection.js';
import { seedDatabase } from './config.js';
import { applyDecision, recordId, saveRecords, type Collection, type Decision } from './publication.js';
import { getReport } from './queries.js';
import { effectivePaperCategories } from './paper-subscriptions.js';

interface Candidate {
  paper: string;
  id: string;
  version: string;
  title: string;
  abstract: string;
  authors: string[];
  confirmedBackground: VerifiedAuthor[];
  affiliations: string[];
  allowedEvidence: string[];
  matchedTopics: string[];
}
interface Manifest {
  schemaVersion: 1;
  runId: string;
  issue: string;
  window: ReturnType<typeof issueWindow>;
  candidates: Candidate[];
  records: Collection['records'];
  coverage: Collection['coverage'];
}

function key(issue: string) {
  return 'arxiv-live:' + issueWindow(issue).issue;
}

export const configuredCategories = (db?: DatabaseSync) => effectivePaperCategories(db, loadPaperInterests(db));

async function collectData(input: DiscoveryInput, window: ReturnType<typeof issueWindow>) {
  const result = await discover(input);
  const queries = (readJson(join(root, 'config', 'queries.json')) as { topics: Record<string, string[]> }).topics;
  const records = new Map<string, Collection['records'][number]>();
  const candidates: Candidate[] = [];
  const coverage = result.coverage;
  for (const entry of result.selected) {
    let paper: Awaited<ReturnType<typeof fetchPaper>>;
    try {
      paper = await fetchPaper(entry.id, entry.announced);
    } catch (error) {
      coverage.push({ source: 'arxiv', scope: entry.id, status: 'failed', cursor: null, error: String(error) });
      continue;
    }
    if (sectionFor(paper.published, window) === 'future') continue;
    const alias = 'paper:' + paper.externalId + paper.revisionKey;
    records.set(alias, { alias, record: paper });
    // Collect abstracts for candidate screening; published papers get their own versioned reading evidence.
    const allowedEvidence = [alias];
    const text = (paper.payload.title + ' ' + paper.payload.abstract).toLowerCase();
    const matchedTopics = Object.entries(queries).filter(([, words]) => words.some(word => text.includes(word.toLowerCase()))).map(([topic]) => topic);
    candidates.push({ paper: alias, id: paper.externalId, version: paper.revisionKey, title: paper.payload.title,
      abstract: paper.payload.abstract, authors: paper.payload.authors, confirmedBackground: [], affiliations: [], allowedEvidence, matchedTopics });
  }
  return { records: [...records.values()], candidates, coverage };
}

export async function collectPapers(db: DatabaseSync, issue: string, input: DiscoveryInput) {
  const window = issueWindow(issue);
  assert(Number.isInteger(input.limit) && input.limit > 0 && input.limit <= 30 && input.papers.length <= input.limit, 'limit must be between 1 and 30 and include pinned papers');
  const runId = key(issue);
  assert(!db.prepare('SELECT 1 FROM daily_report WHERE time_zone = ? AND cutoff_utc = ?').get(window.timeZone, window.until),
    'This issue has already been published');
  const data = await collectData(input, window);
  const manifest: Manifest = { schemaVersion: 1, runId, issue, window, ...data };
  const manifestHash = hash(manifest);
  seedDatabase(db);
  transaction(db, () => {
    assert(!db.prepare('SELECT 1 FROM daily_report WHERE time_zone = ? AND cutoff_utc = ?').get(window.timeZone, window.until),
      'This issue has already been published');
    db.prepare('INSERT INTO run VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING')
      .run(runId, 'arxiv-live', issue, window.timeZone, window.from, window.until);
    if (db.prepare('SELECT 1 FROM evidence_manifest WHERE run_id = ? AND manifest_hash = ?').get(runId, manifestHash)) return;
    const next = db.prepare('SELECT COALESCE(MAX(version), 0) + 1 AS n FROM evidence_manifest WHERE run_id = ?').get(runId);
    saveRecords(db, runId, { observedAt: new Date().toISOString(), records: manifest.records, coverage: manifest.coverage });
    db.prepare('INSERT INTO evidence_manifest VALUES (?, ?, ?, ?)').run(runId, Number(next?.n), manifestHash, JSON.stringify(manifest));
  });
  return { runId, manifestHash, candidateCount: manifest.candidates.length, coverage: manifest.coverage };
}

export function getManifest(db: DatabaseSync, issue: string) {
  const row = db.prepare('SELECT manifest_hash, payload_json FROM evidence_manifest WHERE run_id = ? ORDER BY version DESC LIMIT 1').get(key(issue));
  assert(typeof row?.manifest_hash === 'string' && typeof row?.payload_json === 'string', 'No live evidence manifest for ' + issue);
  const manifest = parseJson(row.payload_json) as Manifest;
  return { manifestHash: row.manifest_hash, ...manifest };
}

function object(input: unknown, name: string): Record<string, unknown> {
  assert(input && typeof input === 'object' && !Array.isArray(input), 'Expected object: ' + name);
  return input as Record<string, unknown>;
}
function string(input: unknown, name: string): string {
  assert(typeof input === 'string' && input.trim(), 'Missing ' + name);
  return input;
}
function strings(input: unknown, name: string) {
  assert(Array.isArray(input), 'Expected list: ' + name);
  return input.map(item => string(item, name));
}

function verifiedEvidence(input: unknown, candidate: Candidate, name: string) {
  const ids = strings(input, name);
  assert(ids.length > 0 && ids.every(entry => candidate.allowedEvidence.includes(entry)), 'Invalid evidence references: ' + name);
  return ids;
}

function researchLinks(input: unknown) {
  if (input === undefined) return [];
  assert(Array.isArray(input) && input.length <= 20, 'Expected up to 20 research links');
  return input.map(value => {
    const row = object(value, 'research link');
    const url = new URL(string(row.url, 'research URL'));
    assert(url.protocol === 'https:' && !url.username && !url.password, 'Research links must use HTTPS URLs without credentials');
    return { label: string(row.label, 'research link label').trim(), url: url.href };
  });
}

function evaluate(db: DatabaseSync, rows: unknown, manifest: Manifest) {
  assert(Array.isArray(rows), 'Missing decisions');
  assert(manifest.candidates.length, 'No collected papers to evaluate');
  const seen = new Set<string>();
  const result: Decision[] = [];
  const linkById = new Map(manifest.records.map(({ alias, record }) => [alias,
    { id: alias, url: record.url, source: record.source }]));
  const references = (aliases: string[]) => aliases.map(alias => linkById.get(alias));
  for (const input of rows) {
    const decision = object(input, 'decision');
    const kind = string(decision.kind, 'kind');
    const alias = string(decision.paper, 'paper');
    const candidate = manifest.candidates.find(item => item.paper === alias);
    assert(candidate && !seen.has(alias), 'Unknown or repeated paper in assessment: ' + alias);
    seen.add(alias);
    if (kind === 'defer' || kind === 'exclude') {
      string(decision.reason, 'exclusion reason');
      continue;
    }
    assert(matchPaperInterest({ title: candidate.title, abstract: candidate.abstract }, loadPaperInterests(db)).eligible, 'Paper is outside configured interests');
    const eventId = 'arxiv:' + candidate.id;
    if (kind === 'add_evidence') {
      result.push({ kind, eventId, evidence: [alias, ...verifiedEvidence(decision.evidence, candidate, 'evidence')] });
      continue;
    }
    assert(kind === 'new_event' || kind === 'material_revision', 'Unsupported decision: ' + kind);
    const draft = object(decision.draft, 'draft');
    const evidence = [alias, ...verifiedEvidence(draft.evidence, candidate, 'evidence')];
    const analysis = object(draft.summary, 'summary');
    assert(Array.isArray(analysis.results), 'Expected results list');
    const contributions = strings(analysis.contributions, 'contributions');
    assert(contributions.length > 0, 'At least one contribution is required');
    const results = analysis.results.map(item => {
      const row = object(item, 'result');
      const sources = verifiedEvidence(row.evidence, candidate, 'result evidence');
      evidence.push(...sources);
      return { result: string(row.result, 'result'), conditions: string(row.conditions, 'conditions'), references: references(sources) };
    });
    const targets = [];
    const remember = db.prepare('INSERT INTO watch_target VALUES (?, ?, ?, 0) ON CONFLICT (id) DO NOTHING');
    for (const [index, author] of candidate.authors.entries()) {
      const verified = candidate.confirmedBackground.find(item => item.name === author);
      const id = verified?.targetId ?? eventId + ':author:' + index;
      remember.run(id, 'person', author);
      targets.push({ id, role: 'author' as const });
    }
    const orgIds = new Set<string>();
    for (const author of candidate.confirmedBackground) {
      evidence.push(...author.identityEvidence, ...author.works.flatMap(work => work.evidence));
      if (candidate.affiliations.includes(author.organization) && !orgIds.has(author.organizationId)) {
        remember.run(author.organizationId, 'organization', author.organization);
        targets.push({ id: author.organizationId, role: 'organization' as const });
        orgIds.add(author.organizationId);
      }
    }
    evidence.push(...candidate.allowedEvidence.filter(id => id.startsWith('paper-header:')));
    result.push({ kind, eventId, eventKind: 'paper', revisionKey: candidate.version,
      previousKey: kind === 'material_revision' ? string(decision.previousKey, 'previousKey') : undefined,
      topicId: string(draft.topicId, 'topicId'), title: candidate.title, reasonToRead: string(draft.reasonToRead, 'reasonToRead'),
      evidence: [...new Set(evidence)], targets,
      summary: {
        background: { affiliations: candidate.affiliations, authors: candidate.authors,
          ...(analysis.authorBackground === undefined ? {} : { notes: string(analysis.authorBackground, 'authorBackground') }),
          verified: candidate.confirmedBackground.map(author => ({ name: author.name, organization: author.organization,
            references: references(author.identityEvidence), works: author.works.map(work => ({
              title: work.title, role: work.role, references: references(work.evidence),
            })) })) },
        problem: string(analysis.problem, 'problem'), contributions, results, approach: string(analysis.approach, 'approach'),
        ...(analysis.reading === undefined ? {} : { reading: string(analysis.reading, 'reading') }),
        ...(analysis.researchLinks === undefined ? {} : { researchLinks: researchLinks(analysis.researchLinks) }),
        ...(kind === 'material_revision' ? { versionDelta: string(analysis.versionDelta, 'versionDelta') } : {}),
      },
    });
  }
  assert(seen.size === manifest.candidates.length, 'Assessment must account for every candidate');
  return result;
}

export function publishPapers(db: DatabaseSync, issue: string, json: unknown) {
  const assessment = object(json, 'assessment');
  const { manifestHash, ...manifest } = getManifest(db, issue);
  assert.equal(assessment.schemaVersion, 1, 'Unsupported assessment schema');
  assert(assessment.runId === manifest.runId && assessment.manifestHash === manifestHash, 'Assessment must cite the current manifest');
  const assessmentHash = hash(assessment);
  transaction(db, () => {
    const existing = db.prepare('SELECT run_id FROM daily_report WHERE time_zone = ? AND cutoff_utc = ?')
      .get(manifest.window.timeZone, manifest.window.until);
    if (existing) {
      assert(existing.run_id === manifest.runId &&
        db.prepare('SELECT 1 FROM assessment_record WHERE run_id = ? AND assessment_hash = ?').get(manifest.runId, assessmentHash),
        'This issue already has a different published assessment');
      return;
    }
    const current = getManifest(db, issue);
    assert.equal(current.manifestHash, manifestHash, 'Manifest changed before publishing');
    const decisions = evaluate(db, assessment.decisions, manifest);
    const aliases = new Map(manifest.records.map(({ alias, record }) => [alias, { id: recordId(record), record }]));
    const id = manifest.runId;
    db.prepare('INSERT INTO assessment_record VALUES (?, ?, ?, 1, ?)').run(id, manifestHash, assessmentHash, JSON.stringify(assessment));
    db.prepare('INSERT INTO daily_report VALUES (?, ?, ?, ?)').run(id, id, manifest.window.timeZone, manifest.window.until);
    const add = db.prepare('INSERT INTO daily_report_item VALUES (?, ?, ?, ?, ?)');
    let rank = 0;
    for (const decision of decisions) {
      const item = applyDecision(db, decision, aliases, manifest.window);
      if (item) add.run(id, item.eventId, item.revisionId, ++rank, item.section);
    }
  });
  return getReport(db, issue);
}
