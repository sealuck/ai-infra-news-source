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
import { matchPaperInterest, paperInterestHash, paperTopicChange, paperTopicRuleKey, type PaperInterests } from './paper-interests.js';
import { minimumIndependentPapers, paperTextEvidence, rankPaperTerms } from './paper-relevance.js';
import { searchSetupOpenAlex, setupDiscoveryReader } from './setup-discovery.js';
import { setupPaperId, setupPaperIndex } from './setup-paper-index.js';

type SamplePaper = { id: string; title: string; abstract: string };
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
      papers.set(id, { id, title: record.payload.title, abstract: record.payload.abstract });
    }
  });
  return { papers: [...papers.values()], rssDates, manifestDates, unavailable };
}

export function comparePaperKeyword(papers: SamplePaper[], before: PaperInterests, after: PaperInterests, topicId: string) {
  const hits = papers.flatMap(paper => {
    const old = matchPaperInterest(paper, before);
    const next = matchPaperInterest(paper, after);
    if (!next.topics.includes(topicId) || old.topics.includes(topicId)) return [];
    return [{ ...paper, newEligible: !old.eligible }];
  });
  return {
    newEligible: hits.filter(hit => hit.newEligible).length,
    hits: hits.sort((a, b) => Number(b.newEligible) - Number(a.newEligible)),
  };
}

type KeywordCheck = ReturnType<typeof paperTopicChange>['checks'][number];
type KeywordResult = KeywordCheck & { excludes: string[]; samples: SamplePaper[] };
const budgetWith = (ms: number, signal?: AbortSignal) =>
  signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);

function keywordSamples(check: Pick<KeywordResult, 'terms' | 'context' | 'excludes'>, papers: SamplePaper[]) {
  const ids = new Set<string>();
  const titles = new Set<string>();
  const samples: SamplePaper[] = [];
  for (const paper of papers) {
    if (/\s[([]\s*artifact\s*[:\])]/i.test(paper.title)) continue;
    if (rankPaperTerms(paperTextEvidence(paper), check.terms, check.context, { requireTechnicalEvidence: true }).score < 8) continue;
    if (check.excludes.length && rankPaperTerms(paperTextEvidence({ title: paper.title, abstract: '' }), check.excludes).score) continue;
    const id = setupPaperId(paper.id);
    const title = paper.title.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
    if (ids.has(id) || titles.has(title)) continue;
    ids.add(id);
    titles.add(title);
    samples.push(paper);
  }
  return samples;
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
        papers.set(check.label, await searchSetupOpenAlex(check.terms, read, check.context));
      }));
    }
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
  history?: typeof keywordHistory; signal?: AbortSignal;
} = {}) {
  const change = paperTopicChange(db, form);
  const { interests, rules, checks } = change;
  const proof = { policy: paperInterestHash(interests), rules: paperTopicRuleKey(rules) };
  if (!checks.length) return { proof, results: [], incomplete: false };
  const sample = recentPaperSample(db);
  const index = setupPaperIndex(db);
  const local = [...sample.papers, ...index.collected()];
  const results = checks.map(check => {
    const rule = { ...check, excludes: interests.excludeTerms };
    return { ...rule, samples: keywordSamples(rule, [...local, ...index.search(check.terms)]) };
  });
  const missing = results.filter(check => check.samples.length < minimumIndependentPapers);
  const history = missing.length ? await (options.history ?? keywordHistory)(missing, options.signal) : undefined;
  options.signal?.throwIfAborted();
  for (const check of missing) {
    check.samples = keywordSamples(check, [...check.samples, ...history?.papers.get(check.label) ?? []]);
  }
  const passed = results.every(check => check.samples.length >= minimumIndependentPapers);
  return { proof: passed ? proof : undefined, sample, results, incomplete: history?.incomplete ?? false };
}

export function assertPaperKeywordEvidence(verification: Awaited<ReturnType<typeof verifyPaperTopic>>) {
  const missing = verification.results.filter(check => check.samples.length < minimumIndependentPapers);
  assert(verification.proof, '关键词验证未通过：' + missing.map(check => check.label + '（' + check.samples.length + ' 篇）').join('、')
    + '。每项至少需要 ' + minimumIndependentPapers + ' 篇独立论文在标题或贡献句中提供依据。'
    + (verification.incomplete ? '部分历史检索未完成，可以重试。' : ''));
  return verification.proof;
}
