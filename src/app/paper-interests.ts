import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { hash, readJson } from '../core/json.js';
import { folded } from '../core/search.js';
import { root, transaction } from '../db/connection.js';
import { hasAcceleratorKernelEvidence, paperTextEvidence, rankPaperTerms } from './paper-relevance.js';
import { arxivWatchEnabled, watchAuthorProfile, watchCatalog, type WatchCatalog } from './watch-settings.js';
import { learnPaperCategories, paperTopicRuleKey } from './paper-subscriptions.js';
export { paperTopicRuleKey };

interface PaperTopic {
  id: string; enabled: boolean; terms: string[]; requiresAny?: string[]; artifact?: 'accelerator-kernel';
  references?: { id: string; title: string }[];
}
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
      const { enabled, terms, requiresAny, artifact, references } = JSON.parse(String(row.rules_json)) as Omit<PaperTopic, 'id'>;
      topics.set(id, { id, enabled, terms, requiresAny, ...(artifact === 'accelerator-kernel' ? { artifact } : {}),
        ...(references?.length ? { references } : {}) });
    }
    value.topics = [...topics.values()];
    // Local distributed subscriptions share the existing news category.
    // A display category alone must not opt other workbenches into it.
    if (!value.topicRoots.includes('distributed') &&
      value.topics.some(t => t.enabled && (t.id === 'distributed' || t.id.startsWith('distributed/')))) {
      value.topicRoots.push('distributed');
    }
    if (!value.topicRoots.includes(setupPaperTopic)
      && [...topics.keys()].some(id => id === setupPaperTopic || id.startsWith(setupPaperTopic + '/'))) {
      value.topicRoots.push(setupPaperTopic);
    }
  }
  return value;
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

type PaperTopicVerification = { policy: string; rules: string; evidence?: { id: string; categories?: string[] }[] };

function ruleChecks(current: PaperTopic | undefined, rules: Omit<PaperTopic, 'id'>) {
  if (!rules.enabled) return [];
  const context = rules.requiresAny ?? [];
  const prior = current?.requiresAny ?? [];
  // Contexts are alternatives, but an empty list removes the requirement entirely.
  const recheckAll = !current?.enabled || current.artifact !== rules.artifact || (prior.length > 0 && !context.length);
  const added = (terms: string[], previous: string[]) => {
    const known = new Set(previous.map(folded));
    return terms.filter(term => !known.has(folded(term)));
  };
  const keywords = recheckAll ? rules.terms : added(rules.terms, current.terms);
  const checks = keywords.map(term => ({ label: term, terms: [term], context }));
  if (!recheckAll && prior.length) for (const word of added(context, prior)) {
    checks.push({ label: '语境 ' + word, terms: rules.terms, context: [word] });
  }
  return checks;
}

// Public exports and read-only audits can open a pre-migration database.
export function hasPaperDirections(db: DatabaseSync) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='paper_direction_rule'").get());
}

// The first rule is also the permanent direction ID. Removing that rule must
// leave its other groups, descendants and historical topic references intact.
export function paperDirections(db: DatabaseSync, interests = loadPaperInterests(db)) {
  const rows = new Map(db.prepare(hasPaperDirections(db)
    ? `SELECT t.id, t.label, d.direction_id, d.removed FROM topic t LEFT JOIN paper_direction_rule d ON d.topic_id = t.id`
    : 'SELECT id, label FROM topic').all().map(row => [String(row.id), row]));
  const groups = new Map<string, { id: string; label: string; rules: PaperTopic[] }>();
  for (const rule of interests.topics) {
    const row = rows.get(rule.id);
    // Disabled legacy settings used to mean deleted. A paused group has an explicit membership.
    if (row?.removed || (!rule.enabled && !row?.direction_id)) continue;
    const id = String(row?.direction_id ?? rule.id);
    const direction = groups.get(id) ?? { id, label: String(rows.get(id)?.label ?? id), rules: [] };
    direction.rules.push(rule);
    groups.set(id, direction);
  }
  return [...groups.values()];
}

export function paperMergeSuggestions(directions: ReturnType<typeof paperDirections>) {
  return directions.flatMap(source => {
    const stem = source.label.replace(/[（(]\d+[）)]$/, '').trimEnd();
    const target = stem !== source.label && directions.find(item => folded(item.label) === folded(stem));
    return target ? [{ source, target }] : [];
  });
}

export function storePaperRule(db: DatabaseSync, id: string, directionId: string, label: string | undefined,
  rules: Omit<PaperTopic, 'id'>, removed = false) {
  if (label) {
    if (directionId === id) {
      db.prepare("INSERT INTO topic (id,parent_id,label) VALUES (?, NULL,'研究兴趣') ON CONFLICT(id) DO NOTHING").run(setupPaperTopic);
    }
    db.prepare('INSERT INTO topic (id,parent_id,label) VALUES (?,?,?)').run(id, directionId === id ? setupPaperTopic : directionId, label);
  }
  db.prepare(`INSERT INTO paper_topic_setting VALUES (?, ?) ON CONFLICT (topic_id)
    DO UPDATE SET rules_json = excluded.rules_json`).run(id, JSON.stringify(rules));
  db.prepare(`INSERT INTO paper_direction_rule (topic_id, direction_id, removed) VALUES (?, ?, ?)
    ON CONFLICT (topic_id) DO UPDATE SET removed = excluded.removed`).run(id, directionId, Number(removed));
}

export function paperTopicChange(db: DatabaseSync, form: URLSearchParams, expectedPolicy?: string, references?: PaperTopic['references']) {
  const interests = loadPaperInterests(db);
  if (expectedPolicy) assert(paperInterestHash(interests) === expectedPolicy, '论文规则已变化，请重新回测。');
  let id = form.get('id');
  let current = interests.topics.find(topic => topic.id === id);
  const directions = paperDirections(db, interests);
  const owner = directions.find(direction => direction.rules.some(rule => rule.id === id));
  assert(!form.has('id') || (current && owner && hash(current) === form.get('version')), '该方向已更新，请刷新后重试。');
  const action = form.get('action');
  assert(action === null || ['save', 'remove', 'enable', 'disable'].includes(action), '无效的论文方向操作。');
  assert(!(form.has('directionId') && form.has('id')), '已有关键词组不能转移方向。');
  if (action === 'remove' || action === 'disable') {
    assert(current && owner, '请选择要操作的关键词组。');
    const { id: target, ...rules } = current;
    return { interests, id: target, directionId: owner.id, rules: { ...rules, enabled: false }, checks: [] };
  }
  if (action === 'enable') assert(current && !current.enabled, '请选择已停用的关键词组。');
  const parsedRules = action === 'enable' && current && !form.has('terms')
    ? { enabled: true, terms: current.terms, requiresAny: current.requiresAny ?? [] } : paperTopicRules(form);
  let newLabel: string | undefined;
  let directionId = owner?.id;
  if (form.has('directionId')) {
    const direction = directions.find(item => item.id === form.get('directionId'));
    assert(direction, '该论文方向已删除，请刷新后重试。');
    directionId = direction.id;
    newLabel = direction.label;
  } else if (!id) {
    const label = form.get('label')?.trim();
    assert(label && label.length <= 36, '请填写方向名称，最多 36 个字符。');
    const labelKey = folded(label);
    const named = db.prepare(hasPaperDirections(db)
      ? `SELECT t.id, t.label FROM topic t LEFT JOIN paper_direction_rule d ON d.topic_id = t.id
        WHERE d.direction_id IS NULL OR d.direction_id = t.id`
      : 'SELECT id, label FROM topic').all().filter(row => folded(String(row.label)) === labelKey);
    assert(!directions.some(item => folded(item.label) === labelKey) && named.length <= 1, '已有同名方向。');
    current = interests.topics.find(topic => topic.id === named[0]?.id);
    id = current?.id ?? null;
    if (!id) {
      assert(!named.length, '已有同名方向。');
      newLabel = label;
    }
  }
  const artifact = form.has('artifact') ? form.get('artifact') : current?.artifact;
  assert(!artifact || artifact === 'accelerator-kernel', '未知的论文限制条件。');
  const rules = { ...parsedRules, enabled: !owner || !!current?.enabled || action === 'enable',
    ...(artifact ? { artifact: 'accelerator-kernel' as const } : {}),
    ...(current?.references ? { references: current.references } : references?.length ? { references } : {}) };
  const ruleKey = paperTopicRuleKey(rules);
  if (!current?.enabled || paperTopicRuleKey(current) !== ruleKey) {
    assert(!directions.some(item => item.rules.some(topic => topic.id !== id && paperTopicRuleKey(topic) === ruleKey)),
      '已有使用相同关键词和语境词的方向。');
  }
  const checks = ruleChecks(current, rules);
  return { interests, id, directionId, rules, checks, newLabel };
}

export function paperTopicProof(change: ReturnType<typeof paperTopicChange>): PaperTopicVerification {
  const { id, directionId, newLabel, rules, interests } = change;
  return { policy: paperInterestHash(interests),
    rules: hash([id, directionId, newLabel, rules.enabled, paperTopicRuleKey(rules), rules.references]) };
}

export function savePaperTopic(db: DatabaseSync, form: URLSearchParams, verification?: PaperTopicVerification) {
  return transaction(db, () => {
    const change = paperTopicChange(db, form, verification?.policy);
    const { id, directionId, rules, checks, newLabel } = change;
    assert(!checks.length || verification?.rules === paperTopicProof(change).rules, '请先通过论文关键词验证。');
    const target = id ?? (directionId ? directionId + '/rule-' : setupPaperTopic + '/custom-') + randomUUID();
    storePaperRule(db, target, directionId ?? target, newLabel, rules, form.get('action') === 'remove');
    if (rules.enabled && verification?.evidence && verification.rules === paperTopicProof(change).rules)
      learnPaperCategories(db, paperTopicRuleKey(rules), verification.evidence);
    return target;
  });
}

// Verify all proofs against the same policy before inserting any sibling group.
export function addVerifiedGroups(db: DatabaseSync, groups: {
  form: URLSearchParams; proof: PaperTopicVerification; references: PaperTopic['references'];
}[]) {
  return transaction(db, () => {
    assert(groups.length, '请选择关键词组。');
    const keys = new Set<string>();
    const changes = groups.map(({ form, proof, references }) => {
      const change = paperTopicChange(db, form, proof.policy, references);
      assert(change.directionId && !change.id && change.rules.enabled && paperTopicProof(change).rules === proof.rules,
        '该组关键词需要重新验证。');
      const key = paperTopicRuleKey(change.rules);
      assert(!keys.has(key), '不能重复添加同一组关键词。');
      keys.add(key);
      if (proof.evidence) learnPaperCategories(db, key, proof.evidence);
      return { directionId: change.directionId, label: change.newLabel, rules: change.rules };
    });
    return changes.map(({ directionId, label, rules }) => {
      const id = directionId + '/rule-' + randomUUID();
      storePaperRule(db, id, directionId, label, rules);
      return id;
    });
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

export function matchPaperInterest(paper: { title: string; abstract: string },
  interests: Pick<PaperInterests, 'enabled' | 'topics' | 'excludeTerms'> = loadPaperInterests()) {
  const unmatched = { topics: [] as string[], terms: [] as string[], score: 0, evidence: null };
  if (!interests.enabled) return { ...unmatched, eligible: true, reason: '论文兴趣范围限制已关闭' };
  const excluded = interests.excludeTerms.length && rankPaperTerms(paperTextEvidence({ title: paper.title, abstract: '' }), interests.excludeTerms).terms[0];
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

// Keep the strict matcher for ordinary selection and keyword validation.
// Only a reviewed daily candidate may link a term and its context across sentences.
export function dailyPaperMatch(paper: { title: string; abstract: string }, interests: PaperInterests) {
  const strict = matchPaperInterest(paper, interests);
  const crossSentence: { topic: string; keywords: string[]; context: string[] }[] = [];
  const regular = { ...strict, requiresReview: false, crossSentence };
  if (strict.eligible || (interests.excludeTerms.length &&
    rankPaperTerms(paperTextEvidence({ title: paper.title, abstract: '' }), interests.excludeTerms).terms.length)) return regular;
  const evidence = paperTextEvidence(paper, true);
  const hits = [];
  for (const rule of interests.topics) {
    if (!rule.enabled || (rule.artifact && !hasAcceleratorKernelEvidence(evidence))) continue;
    const keyword = rankPaperTerms(evidence, rule.terms);
    if (!keyword.score) continue;
    const context = rule.requiresAny ?? [];
    const same = context.length ? rankPaperTerms(evidence, keyword.terms, context) : keyword;
    if (!same.score) {
      // Do not join terms from two different groups of the same direction.
      const matched = rankPaperTerms(evidence, context);
      if (!matched.score) continue;
      crossSentence.push({ topic: rule.id, keywords: keyword.terms, context: matched.terms });
    }
    hits.push({ id: rule.id, ...(same.score ? same : keyword) });
  }
  hits.sort((a, b) => b.score - a.score);
  if (!hits.length) return regular;
  return { eligible: true, requiresReview: true, crossSentence, topics: hits.map(hit => hit.id),
    terms: [...new Set(hits.flatMap(hit => hit.terms))], score: hits[0].score, evidence: hits[0].evidence,
    reason: crossSentence.length ? '关键词和语境词分处不同句子，需核对是否描述同一项贡献' : '关键词命中，规则未确认技术贡献，需模型复核' };
}

export function paperInterestHash(interests = loadPaperInterests()) { return hash(interests); }
