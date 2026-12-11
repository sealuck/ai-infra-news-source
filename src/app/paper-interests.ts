import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { hash, readJson } from '../core/json.js';
import { folded } from '../core/search.js';
import { root, transaction } from '../db/connection.js';
import { hasAcceleratorKernelEvidence, paperTextEvidence, rankPaperTerms } from './paper-relevance.js';
import { arxivWatchEnabled, watchAuthorProfile, watchCatalog, type WatchCatalog } from './watch-settings.js';

interface PaperTopic { id: string; enabled: boolean; terms: string[]; requiresAny?: string[]; artifact?: 'accelerator-kernel' }
export const setupPaperTopic = 'research-interests';

export interface PaperInterests {
  schemaVersion: 1;
  enabled: boolean;
  topicRoots: string[];
  topics: PaperTopic[];
  excludeTerms: string[];
  channels: {
    authors: { enabled: boolean; targetIds: string[]; names: string[] };
    topics: { enabled: boolean };
    links: { enabled: boolean; targetIds: string[]; pages: string[]; paperIds: string[]; maxPapers: number };
  };
  retrieval: { lookbackDays: number; pageSize: number; maxPages: number; requestIntervalMs: number; cacheHours: number };
}
export interface PaperAuthorProfile {
  name: string;
  aliases: string[];
  openAlexId?: string;
  orcid?: string;
  anchorPaper?: string;
  configured?: boolean;
}

export interface PaperTracking {
  interests: PaperInterests;
  authors: string[];
  authorProfiles?: PaperAuthorProfile[];
  pages?: string[];
  linkScopes: { source: string; scope: string }[];
}

export function loadPaperInterests(db?: DatabaseSync): PaperInterests {
  const value = readJson(join(root, 'config', 'paper-interests.json')) as PaperInterests;
  assert(value.schemaVersion === 1 && typeof value.enabled === 'boolean', 'Invalid paper interests schema');
  assert(value.topicRoots.length && value.topicRoots.every(id => /^[a-z0-9-]+$/.test(id)), 'Invalid paper topic roots');
  assert(value.topics.length && value.topics.every(topic => topic.terms.length && topic.terms.every(term => typeof term === 'string' && term.trim())), 'Paper interests require non-empty topic terms');
  assert(new Set(value.topics.map(topic => topic.id)).size === value.topics.length, 'Duplicate paper interest topic');
  const { lookbackDays, pageSize, maxPages, requestIntervalMs, cacheHours } = value.retrieval;
  assert(Number.isInteger(lookbackDays) && lookbackDays > 0 && lookbackDays <= 90, 'Expected 1–90 paper lookback days');
  assert(Number.isInteger(pageSize) && pageSize > 0 && pageSize <= 200, 'Expected 1–200 papers per page');
  assert(Number.isInteger(maxPages) && maxPages > 0 && maxPages <= 20, 'Expected 1–20 search pages');
  assert(requestIntervalMs >= 3000 && cacheHours > 0 && cacheHours <= 24, 'Invalid paper request pacing or cache lifetime');
  assert(Number.isInteger(value.channels.links.maxPapers) && value.channels.links.maxPapers >= 0 && value.channels.links.maxPapers <= 200, 'Invalid linked paper limit');
  for (const page of value.channels.links.pages) assert(URL.parse(page)?.protocol === 'https:', 'Paper pages must use HTTPS');
  if (db) {
    const topics = new Map(value.topics.map(topic => [topic.id, topic]));
    for (const row of db.prepare('SELECT topic_id, rules_json FROM paper_topic_setting ORDER BY rowid').all()) {
      const id = String(row.topic_id);
      const { enabled, terms, requiresAny, artifact } = JSON.parse(String(row.rules_json)) as Omit<PaperTopic, 'id'>;
      topics.set(id, { id, enabled, terms, requiresAny, ...(artifact === 'accelerator-kernel' ? { artifact } : {}) });
    }
    value.topics = [...topics.values()];
    if (!value.topicRoots.includes(setupPaperTopic)
      && [...topics.keys()].some(id => id === setupPaperTopic || id.startsWith(setupPaperTopic + '/'))) {
      value.topicRoots.push(setupPaperTopic);
    }
  }
  return value;
}

export function paperTopicRuleKey({ terms, requiresAny = [], artifact }: Pick<PaperTopic, 'terms' | 'requiresAny' | 'artifact'>) {
  const canonical = (words: string[]) => [...new Set(words.map(folded))].sort();
  return JSON.stringify([canonical(terms), canonical(requiresAny), ...(artifact ? [artifact] : [])]);
}

export function paperTopicRules(form: URLSearchParams) {
  const words = (key: string, limit: number) => {
    const values = [...new Map((form.get(key) ?? '').split(/\r?\n/).map(line => line.normalize('NFKC').trim())
      .filter(Boolean).map(word => [folded(word), word])).values()];
    assert(values.length <= limit && values.every(value => value.length <= 65 && /^[a-z0-9][a-z0-9 \-_.+/]*$/i.test(value)),
      '请每行填写一个英文关键词，最多 ' + limit + ' 个，每个最多 65 个字符。');
    return values;
  };
  const terms = words('terms', 20);
  const requiresAny = words('requiresAny', 16);
  assert(terms.length, '请至少填写一个关键词。');
  assert([...terms, ...requiresAny].join('').length <= 650, '关键词总长度过长，请精简后保存。');
  return { enabled: true, terms, requiresAny };
}

type PaperTopicVerification = { policy: string; rules: string };

export function paperTopicChange(db: DatabaseSync, form: URLSearchParams, expectedPolicy?: string) {
  const interests = loadPaperInterests(db);
  if (expectedPolicy) assert(paperInterestHash(interests) === expectedPolicy, '论文规则已变化，请重新回测。');
  let id = form.get('id');
  let current = interests.topics.find(topic => topic.id === id);
  assert(!form.has('id') || (current?.enabled && hash(current) === form.get('version')), '该方向已更新，请刷新后重试。');
  const action = form.get('action');
  assert(action === null || action === 'save' || action === 'remove', '无效的论文方向操作。');
  if (action === 'remove') {
    assert(current, '请选择要删除的论文方向。');
    const { id: target, ...rules } = current;
    return { interests, id: target, rules: { ...rules, enabled: false }, checks: [] };
  }
  const parsedRules = paperTopicRules(form);
  let newLabel: string | undefined;
  if (!id) {
    const label = form.get('label')?.trim();
    assert(label && label.length <= 36, '请填写方向名称，最多 36 个字符。');
    const labelKey = folded(label);
    const named = db.prepare('SELECT id, parent_id, label FROM topic').all().filter(row => folded(String(row.label)) === labelKey);
    const directions = interests.topics.filter(topic => named.some(row => row.id === topic.id));
    assert(!directions.some(topic => topic.enabled) && directions.length <= 1, '已有同名方向。');
    current = directions[0];
    id = current?.id ?? null;
    if (!id) {
      assert(!named.some(row => row.parent_id === 'compiler'), '已有同名方向。');
      newLabel = label;
    }
  }
  const rules = { ...parsedRules, ...(current?.artifact ? { artifact: current.artifact } : {}) };
  const ruleKey = paperTopicRuleKey(rules);
  if (!current?.enabled || paperTopicRuleKey(current) !== ruleKey) {
    assert(!interests.topics.some(topic => topic.enabled && topic.id !== id && paperTopicRuleKey(topic) === ruleKey),
      '已有使用相同关键词和语境词的方向。');
  }
  const checks = rules.terms.filter(term => !current?.terms.some(word => folded(word) === folded(term)))
    .map(term => ({ label: term, terms: [term], context: rules.requiresAny }));
  if (current) for (const context of rules.requiresAny) {
    if (!current.requiresAny?.some(word => folded(word) === folded(context))) {
      checks.push({ label: '语境 ' + context, terms: rules.terms, context: [context] });
    }
  }
  return { interests, id, rules, checks, newLabel };
}

export function savePaperTopic(db: DatabaseSync, form: URLSearchParams, verification?: PaperTopicVerification) {
  return transaction(db, () => {
    const { id, rules, checks, newLabel } = paperTopicChange(db, form, verification?.policy);
    assert(!checks.length || verification?.rules === paperTopicRuleKey(rules), '请先通过论文关键词验证。');
    const target = id ?? 'compiler/custom-' + randomUUID();
    if (newLabel) db.prepare("INSERT INTO topic (id, parent_id, label) VALUES (?, 'compiler', ?)").run(target, newLabel);
    // Keep the topic ID for historical entries and to override bundled defaults on future starts.
    db.prepare(`INSERT INTO paper_topic_setting VALUES (?, ?) ON CONFLICT (topic_id)
      DO UPDATE SET rules_json = excluded.rules_json`).run(target, JSON.stringify(rules));
    return target;
  });
}

export function resolvePaperTracking(interests = loadPaperInterests(), seed: WatchCatalog = watchCatalog()): PaperTracking {
  const profiles: PaperAuthorProfile[] = interests.channels.authors.names.map(name => name.trim()).filter(Boolean)
    .map(name => ({ name, aliases: [], configured: true }));
  const linkScopes: PaperTracking['linkScopes'] = [];
  const authorIds = interests.channels.authors.targetIds;
  const linkIds = new Set([...authorIds, ...interests.channels.links.targetIds]);
  const targetById = new Map(seed.targets.map(target => [target.id, target]));
  const identitiesByTarget = new Map<string, WatchCatalog['identifiers']>();
  for (const identity of seed.identifiers) {
    const identities = identitiesByTarget.get(identity.targetId) ?? [];
    identities.push(identity);
    identitiesByTarget.set(identity.targetId, identities);
  }
  for (const id of new Set([...linkIds, ...seed.targets.filter(target => target.arxivTracking).map(target => target.id)])) {
    const target = targetById.get(id);
    assert(target, 'Unknown paper watch target: ' + id);
    const identities = identitiesByTarget.get(id) ?? [];
    const configured = authorIds.includes(id);
    if (configured) assert(target.kind === 'person', 'Author channel requires a person: ' + id);
    if (arxivWatchEnabled(target, authorIds)) {
      const profile = watchAuthorProfile(target, identities, configured);
      if (profile) profiles.push({ ...profile, configured });
    }
    if (target.trackingEnabled && !target.removed && linkIds.has(id)) {
      for (const identity of identities) {
        if (identity.namespace === 'x') linkScopes.push({ source: 'x', scope: identity.value.toLowerCase() });
        if (identity.namespace === 'github-repo') {
          linkScopes.push(...['github-release', 'github-pr'].map(source => ({ source, scope: identity.value.toLowerCase() })));
        }
      }
    }
  }
  return { interests, authors: [...new Set(profiles.map(profile => profile.name))], authorProfiles: profiles, linkScopes };
}

export function matchPaperInterest(paper: { title: string; abstract: string }, interests = loadPaperInterests()) {
  const unmatched = { topics: [] as string[], terms: [] as string[], score: 0, evidence: null };
  if (!interests.enabled) return { ...unmatched, eligible: true, reason: '论文兴趣范围限制已关闭' };
  const excluded = rankPaperTerms(paperTextEvidence({ title: paper.title, abstract: '' }), interests.excludeTerms).terms[0];
  if (excluded) return { ...unmatched, eligible: false, reason: '标题命中排除词：' + excluded };
  const evidence = paperTextEvidence(paper);
  const acceleratorKernel = interests.topics.some(topic => topic.enabled && topic.artifact)
    && hasAcceleratorKernelEvidence(evidence);
  const ranked = interests.topics.filter(topic => topic.enabled && (!topic.artifact || acceleratorKernel)).map(topic =>
    ({ id: topic.id, ...rankPaperTerms(evidence, topic.terms, topic.requiresAny, { requireTechnicalEvidence: true }) }));
  const matches = ranked.filter(match => match.score > 0);
  const best = matches.reduce<(typeof matches)[number] | undefined>((strongest, match) =>
    !strongest || match.score > strongest.score ? match : strongest, undefined);
  if (!best?.evidence) {
    const supportingTerms = [...new Set(ranked.flatMap(match => match.rejectedCompilerTerms))];
    return { ...unmatched, eligible: false, reason: supportingTerms.length
      ? '泛编译词仅出现在辅助描述中：' + supportingTerms.join('、')
      : '标题和摘要未命中带所需语境的论文兴趣词' };
  }
  const labels = { title: '标题', contribution: '贡献描述', abstract: '摘要' };
  return { eligible: true, topics: matches.map(match => match.id), terms: [...new Set(matches.flatMap(match => match.terms))],
    score: best.score, evidence: best.evidence, reason: labels[best.evidence] + '命中论文兴趣词，进入贡献复核' };
}

export function paperInterestHash(interests = loadPaperInterests()) { return hash(interests); }
