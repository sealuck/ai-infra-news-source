import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { hash, readJson } from '../core/json.js';
import { root, transaction } from '../db/connection.js';
import { watchCatalog, type WatchCatalog } from './watch-settings.js';

interface PaperTopic { id: string; enabled: boolean; discover?: boolean; terms: string[]; requiresAny?: string[] }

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
export interface PaperTracking {
  interests: PaperInterests;
  authors: string[];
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
      topics.set(id, { id, ...JSON.parse(String(row.rules_json)) as Omit<PaperTopic, 'id'> });
    }
    value.topics = [...topics.values()];
  }
  return value;
}

export function savePaperTopic(db: DatabaseSync, form: URLSearchParams) {
  const id = form.get('id') || 'compiler/custom-' + randomUUID();
  transaction(db, () => {
    const current = loadPaperInterests(db).topics.find(topic => topic.id === id);
    assert(!form.has('id') || (current && hash(current) === form.get('version')), '该方向已更新，请刷新后重试。');
    if (form.get('action') === 'reset') {
      assert(current && loadPaperInterests().topics.some(topic => topic.id === id), '该方向没有项目默认配置。');
      db.prepare('DELETE FROM paper_topic_setting WHERE topic_id = ?').run(id);
      return;
    }
    const words = (key: string, limit: number) => {
      const values = [...new Map((form.get(key) ?? '').split(/\r?\n/).map(line => line.normalize('NFKC').trim())
        .filter(Boolean).map(word => [word.toLowerCase(), word])).values()];
      assert(values.length <= limit && values.every(value => value.length <= 65 && /^[a-z0-9][a-z0-9 \-_.+/]*$/i.test(value)),
        '请每行填写一个英文关键词，最多 ' + limit + ' 个，每个最多 65 个字符。');
      return values;
    };
    const terms = words('terms', 20);
    const requiresAny = words('requiresAny', 16);
    assert(terms.length, '请至少填写一个关键词。');
    assert([...terms, ...requiresAny].join('').length <= 650, '关键词总长度过长，请精简后保存。');
    if (!current) {
      const label = form.get('label')?.trim();
      assert(label && label.length <= 36, '请填写方向名称，最多 36 个字符。');
      assert(!db.prepare("SELECT 1 FROM topic WHERE parent_id = 'compiler' AND label = ? COLLATE NOCASE").get(label), '已有同名方向。');
      db.prepare("INSERT INTO topic (id, parent_id, label) VALUES (?, 'compiler', ?)").run(id, label);
    }
    const rules = { enabled: form.has('enabled'), discover: form.has('discover'), terms, requiresAny };
    db.prepare(`INSERT INTO paper_topic_setting VALUES (?, ?) ON CONFLICT (topic_id)
      DO UPDATE SET rules_json = excluded.rules_json`).run(id, JSON.stringify(rules));
  });
  return id;
}

export function resolvePaperTracking(interests = loadPaperInterests(), seed: WatchCatalog = watchCatalog()): PaperTracking {
  const authors = [...interests.channels.authors.names];
  const linkScopes: PaperTracking['linkScopes'] = [];
  for (const id of new Set([...interests.channels.authors.targetIds, ...interests.channels.links.targetIds])) {
    const target = seed.targets.find(target => target.id === id);
    assert(target, 'Unknown paper watch target: ' + id);
    if (!target.trackingEnabled) continue;
    const identities = seed.identifiers.filter(identity => identity.targetId === id);
    if (interests.channels.authors.targetIds.includes(id)) {
      assert(target.kind === 'person', 'Author channel requires a person: ' + id);
      const names = identities.filter(identity => identity.namespace === 'arxiv-author').map(identity => identity.value);
      authors.push(...(names.length ? names : [target.name]));
    }
    if (interests.channels.links.targetIds.includes(id) || interests.channels.authors.targetIds.includes(id)) {
      for (const identity of identities) {
        if (identity.namespace === 'x') linkScopes.push({ source: 'x', scope: identity.value.toLowerCase() });
        if (identity.namespace === 'github-repo') {
          linkScopes.push(...['github-release', 'github-pr'].map(source => ({ source, scope: identity.value.toLowerCase() })));
        }
      }
    }
  }
  return { interests, authors: [...new Set(authors.map(name => name.trim()).filter(Boolean))], linkScopes };
}

function hasTerm(text: string, term: string) {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '[\\s-]+');
  return new RegExp('(?:^|[^a-z0-9])' + escaped + '(?=$|[^a-z0-9])', 'i').test(text);
}

export function matchPaperInterest(paper: { title: string; abstract: string }, interests = loadPaperInterests()) {
  if (!interests.enabled) return { eligible: true, topics: [], terms: [], reason: '论文兴趣范围限制已关闭' };
  const excluded = interests.excludeTerms.find(term => hasTerm(paper.title, term));
  if (excluded) return { eligible: false, topics: [], terms: [], reason: '标题命中排除词：' + excluded };
  const sentences = paper.abstract.split(/(?<=[.!?])\s+(?=[A-Z])/);
  const focus = sentences.filter(sentence => /\b(?:we (?:present|propose|introduce|develop|design|build)|our (?:compiler|approach|method|framework|system)|this (?:paper|work) (?:presents|proposes|introduces))\b/i.test(sentence));
  const evidence = [paper.title, ...focus, ...(!focus.length && paper.abstract.length < 200 ? [paper.abstract] : [])];
  const topics = interests.topics.filter(topic => topic.enabled && evidence.some(text => topic.terms.some(term => hasTerm(text, term))
    && (!topic.requiresAny?.length || topic.requiresAny.some(term => hasTerm(text, term)))));
  const terms = [...new Set(topics.flatMap(topic => topic.terms.filter(term => hasTerm(paper.title + ' ' + paper.abstract, term))))];
  return { eligible: topics.length > 0, topics: topics.map(topic => topic.id), terms,
    reason: topics.length ? '标题或贡献描述命中编译器／MLIR兴趣词' : '未在标题或贡献描述中命中论文兴趣范围' };
}

export function paperInterestHash(interests = loadPaperInterests()) { return hash(interests); }
