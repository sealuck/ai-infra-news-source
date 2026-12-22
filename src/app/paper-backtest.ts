import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { paperRss } from '../collectors/paper-search.js';
import { readHtml } from '../collectors/arxiv.js';
import { searchSetupArxiv } from '../collectors/arxiv-setup.js';
import { readJson } from '../core/json.js';
import { root } from '../db/connection.js';
import { candidateEditions, candidateManifest } from './daily.js';
import { matchPaperInterest, paperTopicChange, paperTopicProof, paperTopicRuleKey, type PaperInterests } from './paper-interests.js';
import { minimumIndependentPapers } from './paper-relevance.js';
import { searchSetupOpenAlex, setupDiscoveryReader } from './setup-discovery.js';
import { setupPaperId, setupPaperIndex } from './setup-paper-index.js';

type SamplePaper = { categories?: string[]; id: string; title: string; abstract: string };
type Snapshot = { announced: string; rows: SamplePaper[] };
const maxBatches = 7;

function files(directory: string, pattern: RegExp) {
  try { return readdirSync(directory).filter(name => pattern.test(name)).sort().reverse(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}

export function savedPaperRssBatches(limit = maxBatches) {
  const cache = join(root, 'var', 'paper-backtest');
  const outputs = join(root, 'outputs');
  const batches = new Map<string, SamplePaper[]>();
  const recordBatch = ({ announced, rows }: Snapshot) => {
    const date = announced.slice(0, 10);
    if (rows.length) batches.set(date, [...(batches.get(date) ?? []), ...rows]);
  };
  let unavailable = 0;
  const load = (read: () => void) => {
    try { read(); }
    catch { unavailable++; }
  };
  for (const name of files(cache, /^\d{4}-\d{2}-\d{2}\.json$/).slice(0, limit)) {
    load(() => recordBatch(readJson(join(cache, name)) as Snapshot));
  }
  // Saved diagnostic RSS captures cover announcements from before routine snapshots were added.
  if (batches.size < limit) for (const name of files(outputs, /^arxiv-rss-check-[a-z]+\.xml$/)) {
    load(() => {
      const xml = readFileSync(join(outputs, name), 'utf8');
      if (/<rss\b/.test(xml)) recordBatch(paperRss(xml));
    });
  }
  const batchDates = [...batches.keys()].sort().reverse().slice(0, limit);
  return { batches: batchDates.map(date => ({ date, rows: batches.get(date)! })), unavailable };
}

export function recentPaperSample(db: DatabaseSync) {
  const { batches, unavailable: rssUnavailable } = savedPaperRssBatches();
  const outputs = join(root, 'outputs');
  const rssDates = batches.map(batch => batch.date);
  const papers = new Map(batches.flatMap(batch => batch.rows.map(row => [row.id, row] as const)));
  let unavailable = rssUnavailable;
  const load = (read: () => void) => {
    try { read(); }
    catch { unavailable++; }
  };
  const manifests = files(outputs, /^daily-manifest-\d{4}-\d{2}-\d{2}\.json$/);
  const editions = [...new Set([...candidateEditions(db), ...manifests.map(name => name.slice(15, -5))])]
    .sort().reverse().slice(0, maxBatches);
  const manifestDates: string[] = [];
  for (const edition of editions) load(() => {
    const manifest = candidateManifest(db, edition)
      ?? readJson(join(outputs, 'daily-manifest-' + edition + '.json')) as ReturnType<typeof candidateManifest>;
    if (!manifest) return;
    manifestDates.push(edition);
    for (const { record } of manifest.collection.records) {
      if (record.source !== 'arxiv' || typeof record.payload.title !== 'string' || typeof record.payload.abstract !== 'string') continue;
      const id = record.externalId + record.revisionKey;
      papers.set(id, { id, title: record.payload.title, abstract: record.payload.abstract,
        ...(Array.isArray(record.payload.categories) && { categories: record.payload.categories }) });
    }
  });
  return { papers: [...papers.values()], rssDates, manifestDates, unavailable };
}

export function comparePaperKeyword(papers: SamplePaper[], before: PaperInterests, after: PaperInterests, topicId: string) {
  const isolate = (policy: PaperInterests) => ({ ...policy, topics: policy.topics.filter(topic => topic.id === topicId) });
  const prior = isolate(before);
  const changed = isolate(after);
  const hits: (SamplePaper & { newEligible: boolean; score: number })[] = [];
  const lost: SamplePaper[] = [];
  for (const paper of papers) {
    const old = matchPaperInterest(paper, prior);
    const next = matchPaperInterest(paper, changed);
    if (old.eligible && !next.eligible) lost.push(paper);
    if (!old.eligible && next.eligible) hits.push({ ...paper, score: next.score,
      newEligible: !matchPaperInterest(paper, before).eligible });
  }
  return {
    lost, considered: papers.length, strong: hits.filter(hit => hit.score >= 8).length,
    newEligible: hits.filter(hit => hit.newEligible).length,
    hits: hits.sort((a, b) => Number(b.newEligible) - Number(a.newEligible)),
  };
}

type Rule = PaperInterests['topics'][number];
type KeywordCheck = ReturnType<typeof paperTopicChange>['checks'][number];
type KeywordResult = KeywordCheck & {
  excludes: string[]; samples: SamplePaper[]; rule: Rule; previous?: Rule;
};
const budgetWith = (ms: number, signal?: AbortSignal) =>
  signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);

export function excludeReferences(references: Rule['references'] = []) {
  const ids = new Set(references.map(p => setupPaperId(p.id)));
  const titles = new Set(references.map(p => titleKey(p.title)));
  return (paper: SamplePaper) => !ids.has(setupPaperId(paper.id)) && !titles.has(titleKey(paper.title));
}

export function titleKey(title: string) {
  return title.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

export const isArtifactTitle = (title: string) => /\s[([]\s*artifact\s*[:\])]/i.test(title);

export function keywordSamples(check: Omit<KeywordResult, 'samples'>, papers: SamplePaper[]) {
  const ids = new Set<string>();
  const titles = new Set<string>();
  const added: SamplePaper[] = [];
  const retained: SamplePaper[] = [];
  const rule = { ...check.rule, terms: check.terms, requiresAny: check.context };
  const policy = { enabled: true, excludeTerms: check.excludes, topics: [rule] };
  const prior = check.previous?.enabled && { ...policy, topics: [check.previous] };
  const independent = excludeReferences(rule.references);
  for (const paper of papers) {
    if (!independent(paper) || isArtifactTitle(paper.title)) continue;
    const id = setupPaperId(paper.id);
    const title = titleKey(paper.title);
    if (!id || !title || ids.has(id) || titles.has(title)) continue;
    if (matchPaperInterest(paper, policy).score < 8) continue;
    ids.add(id);
    titles.add(title);
    if (prior && matchPaperInterest(paper, prior).eligible) retained.push(paper);
    else added.push(paper);
  }
  return [...added, ...retained];
}

export async function keywordHistory(checks: KeywordResult[], signal?: AbortSignal) {
  const budget = budgetWith(25_000, signal);
  const papers = new Map<string, SamplePaper[]>();
  let incomplete = false;
  if (process.env.OPENALEX_API_KEY?.trim()) {
    const openAlexBudget = budgetWith(9_000, budget);
    const read = setupDiscoveryReader(readHtml, openAlexBudget);
    for (let offset = 0; offset < checks.length && !openAlexBudget.aborted; offset += 3) {
      await Promise.all(checks.slice(offset, offset + 3).map(async check => {
        papers.set(check.label, await searchSetupOpenAlex(check.terms, read, check.context, () => { incomplete = true; }));
      }));
    }
    if (openAlexBudget.aborted) incomplete = true;
  }
  const pending = checks.filter(check =>
    keywordSamples(check, [...check.samples, ...papers.get(check.label) ?? []]).length < minimumIndependentPapers);
  const arxiv = await searchSetupArxiv(pending.map(check => ({ term: check.label, terms: check.terms, citedTitles: [],
    requiresAny: check.context })), readHtml, undefined, budget);
  for (const item of arxiv) {
    if (item.failed) incomplete = true;
    else papers.set(item.term, [...papers.get(item.term) ?? [], ...item.papers]);
  }
  signal?.throwIfAborted();
  return { papers, incomplete };
}

export async function verifyPaperTopic(db: DatabaseSync, form: URLSearchParams, options: {
  history?: typeof keywordHistory; signal?: AbortSignal; sample?: ReturnType<typeof recentPaperSample>;
  references?: Rule['references'];
} = {}) {
  const change = paperTopicChange(db, form, undefined, options.references);
  const { interests, rules, checks } = change;
  const proof = paperTopicProof(change);
  const previous = interests.topics.find(topic => topic.id === change.id);
  if (!rules.enabled || previous?.enabled && paperTopicRuleKey(previous) === paperTopicRuleKey(rules)) {
    return { proof, results: [], incomplete: false };
  }
  options.signal?.throwIfAborted();
  const rule = { ...rules, id: change.id ?? 'new-rule' };
  const source = options.sample ?? recentPaperSample(db);
  const sample = { ...source, papers: source.papers.filter(excludeReferences(rule.references)) };
  const after = { ...interests, topics: [...interests.topics.filter(topic => topic.id !== rule.id), rule] };
  const comparison = comparePaperKeyword(sample.papers, interests, after, rule.id);
  const index = setupPaperIndex(db);
  const local = [...sample.papers, ...index.collected()];
  const results = checks.map(check => {
    const target = { ...check, rule, previous, excludes: interests.excludeTerms };
    return { ...target, samples: keywordSamples(target, [...local, ...index.search(check.terms, check.context)]) };
  });
  const missing = results.filter(check => check.samples.length < minimumIndependentPapers);
  let history;
  if (missing.length) {
    try { history = await (options.history ?? keywordHistory)(missing, options.signal); }
    catch (error) {
      if (error instanceof assert.AssertionError) throw error;
      history = { papers: new Map<string, SamplePaper[]>(), incomplete: true };
    }
  }
  options.signal?.throwIfAborted();
  for (const check of missing) {
    check.samples = keywordSamples(check, [...check.samples, ...history?.papers.get(check.label) ?? []]);
  }
  const passed = results.every(check => check.samples.length >= minimumIndependentPapers);
  if (passed) {
    // Changes may only validate an added term, or remove one without a new
    // network check. Recompute category support for the complete edited group.
    const context = rule.requiresAny ?? [];
    const supporting = [...results.flatMap(check => check.samples),
      ...(previous ? [...local, ...index.search(rule.terms, context)] : [])];
    proof.evidence = keywordSamples({ label: rule.id, terms: rule.terms, context, rule, excludes: interests.excludeTerms },
      supporting.filter(p => p.categories?.length)).map(({ id, categories }) => ({ id, categories }));
  }
  return { proof: passed ? proof : undefined, sample, comparison, results, incomplete: history?.incomplete ?? false };
}

export function assertPaperKeywordEvidence(verification: Awaited<ReturnType<typeof verifyPaperTopic>>) {
  const missing = verification.results.filter(check => check.samples.length < minimumIndependentPapers);
  assert(verification.proof, '关键词验证未通过：' + missing.map(check => check.label + '（' + check.samples.length + ' 篇）').join('、')
    + '。每项至少需要 ' + minimumIndependentPapers + ' 篇独立论文在标题或贡献句中提供依据。'
    + keywordReplayText(keywordReplayStats(verification))
    + (verification.incomplete ? '部分历史检索未完成，可以重试。' : ''));
  return verification.proof;
}

// Carry counts through the settings redirect, not paper titles, queries or abstracts.
export function keywordReplayStats({ comparison, results }: Awaited<ReturnType<typeof verifyPaperTopic>>) {
  if (!comparison) return '';
  const { considered, hits, lost, strong, newEligible } = comparison;
  const supported = results.length ? Math.min(...results.map(check => check.samples.length)) : 0;
  return [considered, hits.length, lost.length, strong, supported, newEligible].join(',');
}

export function keywordReplayText(stats: string | null) {
  if (!stats || !/^\d{1,9}(?:,\d{1,9}){5}$/.test(stats)) return '';
  const [considered, added, lost, strong, supported, newEligible] = stats.split(',').map(Number);
  return (considered ? '本地回放 ' + considered + ' 个论文版本，本组新增命中 ' + added + ' 个，减少 ' + lost + ' 个。'
    : '暂无本地回放样本。')
    + (added ? '新增中 ' + newEligible + ' 个此前未被其他组命中。'
      + strong + ' 个命中标题或贡献句，' + (added - strong) + ' 个仅命中摘要其他部分。' : '')
    + (supported ? '合并本地索引与补查结果后，每项至少有 ' + supported + ' 篇独立论文支持。' : '');
}
