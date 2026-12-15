import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { assistantKeywords } from '../src/app/assistant-keywords.js';
import { createKeywordReviewer } from '../src/app/assistant-keyword-review.js';
import { seedDatabase } from '../src/app/config.js';
import { compareKeywordGroups } from '../src/app/keyword-comparison.js';
import { loadPaperInterests, matchPaperInterest, paperDirections } from '../src/app/paper-interests.js';
import { projectTools, type PendingAssistantProposal } from '../src/app/project-agent-tools.js';
import { setupPaperIndex } from '../src/app/setup-paper-index.js';
import { openDatabase } from '../src/db/connection.js';

function fixture(t: TestContext) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedDatabase(db);
  return db;
}

const paper = (n: number, title: string, abstract = 'We propose a new method.') => ({
  id: '9901.' + String(n).padStart(5, '0') + 'v1', title, abstract, authors: [], categories: [], submitted: null,
});
const reference = paper(1, 'MLIR: lunar cedar and solar birch');
const groups = [{ keyword: 'lunar', context: 'cedar' }, { keyword: 'solar', context: 'birch' }];
const papers = [reference, ...[2, 3, 4].map(n => paper(n, 'Lunar Cedar ' + n)), ...[5, 6, 7].map(n => paper(n, 'Solar Birch ' + n))];
const sample = { papers, rssDates: [], manifestDates: [], unavailable: 0 };
const params = { topic: 'compiler/mlir', references: ['https://arxiv.org/pdf/9901.00001v1.pdf'], groups, apply: true };

function decide(input: object, result = (p: { id: string; title: string }) => ({ related: true, evidence: p.title })) {
  const { papers, searches } = input as { papers: { id: string; title: string }[]; searches: { term: string; candidateIds: string[] }[] };
  return { decisionsByKeyword: Object.fromEntries(searches.map(({ term, candidateIds }) => [term,
    Object.fromEntries(candidateIds.map(id => [id, { reason: 'technical evidence', ...result(papers.find(p => p.id === id)!) }]))])) };
}

test('ranking keeps complementary groups and discounts other versions, repeated titles and existing coverage', () => {
  const policy = { ...loadPaperInterests(), topics: [{ id: 'old', terms: ['prior path'], enabled: true },
    { id: 'paused', terms: ['paused'], enabled: false }] };
  const pool = [...papers, { ...reference, id: '9901.00001v2' }, paper(8, reference.title.toUpperCase()),
    paper(9, 'Lunar Cedar with prior path'), paper(10, 'Lunar Birch'), paper(11, 'Solar Cedar'),
    paper(12, 'Paused'), paper(13, 'Lunar Cedar 2')];
  const result = compareKeywordGroups(policy, pool, [
    ...groups.map(item => ({ rule: { terms: [item.keyword], requiresAny: [item.context] } })),
    { rule: { terms: ['lunar cedar'] } }, { rule: { terms: ['paused'] } }, { rule: { terms: ['Prior path'] } },
  ], [reference]);
  assert.equal(result.considered, pool.length - 3);
  const byIndex = result.choices.sort((a, b) => a.index - b.index);
  assert.deepEqual(byIndex.map(r => r.checked), [true, true, false, false, false]);
  assert.deepEqual(byIndex.map(r => r.distinct).slice(0, 3), [3, 3, 0]);
  assert.deepEqual(byIndex.map(r => r.added).slice(0, 2), [4, 3]);
  assert.equal(byIndex[0].overlap, 1);
  assert.deepEqual(byIndex.slice(3).map(r => r.existing), ['inactive', 'active']);
});

test('local index tests the context before the 120-row cap and then requires the same sentence', async t => {
  const db = fixture(t);
  const index = setupPaperIndex(db);
  const crowded = Array.from({ length: 130 }, (_, i) => paper(i + 100, 'Lunar lunar lunar ' + i));
  index.save([...crowded, ...[2, 3, 4].map(n => paper(n, 'Study ' + n, 'We present a lunar method for cedar.')),
    paper(9, 'Other', 'We propose a lunar method. We also evaluate cedar.')]);
  assert.equal(index.search(['lunar']).some(p => p.title.startsWith('Study')), false);
  assert.equal(index.search(['lunar'], ['cedar', 'birch']).length, 4);
  const { report } = await assistantKeywords(db, { groups: [groups[0]] }, undefined, { ...sample, papers: [] });
  assert('results' in report);
  assert.equal(report.results[0].independentSupport, 3);
  assert.equal(report.results[0].examples[0].excerpt, 'We present a lunar method for cedar.');
  assert(report.results[0].candidateForReview);
  assert(!report.results[0].recommended);
});

test('a narrower pair already captured by an active multi-term rule adds nothing, changing the context still can', () => {
  const policy = { ...loadPaperInterests(), topics: [{ id: 'old', terms: ['lunar', 'solar'], requiresAny: ['cedar', 'birch'], enabled: true }] };
  const paper1 = paper(1, 'GPU kernels', 'We propose a lunar method for cedar.');
  const rules = [{ rule: { terms: ['lunar'], requiresAny: ['cedar'], artifact: 'accelerator-kernel' as const } },
    { rule: { terms: ['lunar'], requiresAny: ['pine'] } }];
  const first = compareKeywordGroups(policy, [paper1], rules);
  assert.equal(first.choices.find(item => item.index === 0)?.existing, 'covered');
  paper1.abstract = 'We propose a lunar method for pine.';
  const second = compareKeywordGroups(policy, [paper1], rules);
  assert.equal(second.choices[0].index, 1);
  assert.equal(second.choices[0].strong, 1);
  assert.deepEqual(second.choices.map(item => item.checked), [true, false]);
});

test('assistant previews multiple verified pairs, saves atomically and invalidates stale confirmations', async t => {
  const db = fixture(t);
  let calls = 0;
  const reviewer = createKeywordReviewer(async (_, input) => { calls++; return decide(input); });
  const run = () => assistantKeywords(db, params, undefined, sample, reviewer);
  const before = loadPaperInterests(db);
  const { proposal, report } = await run();
  assert(proposal && 'results' in report);
  assert.equal(report.consideredVersions, 6);
  assert.deepEqual(report.coverage[0].matchedGroups[0].terms, ['MLIR']);
  assert.deepEqual(report.results.map(row => row.independentSupport), [3, 3]);
  assert(report.results.every(r => r.recommended && r.referenceHits[0] === reference.id));
  assert.deepEqual(loadPaperInterests(db), before);
  db.exec("CREATE TRIGGER reject_second BEFORE INSERT ON paper_topic_setting WHEN new.rules_json LIKE '%solar%' BEGIN SELECT RAISE(ABORT,'rollback test'); END");
  assert.throws(proposal.confirm, /rollback test/);
  assert.deepEqual(loadPaperInterests(db), before);
  db.exec('DROP TRIGGER reject_second');
  const stale = (await run()).proposal!;
  assert.equal(calls, 1);
  assert.match(proposal.confirm(), /tab=papers/);
  assert.throws(stale.confirm, /已变化/);
  const owner = paperDirections(db).find(d => d.id === params.topic)!;
  assert.equal(owner.rules.length, 3);
  assert.deepEqual(owner.rules.slice(1).map(row => row.references), [0, 1].map(() => [{ id: reference.id, title: reference.title }]));
  const after = loadPaperInterests(db);
  assert(matchPaperInterest(paper(11, 'Lunar Cedar'), after).eligible);
  assert(!matchPaperInterest(paper(12, 'Lunar Birch'), after).eligible);
  assert(!(await run()).proposal);
});

test('missing revisions, duplicate groups and an under-supported sibling cannot enter a save proposal', async t => {
  const db = fixture(t);
  const run = (references: string[]) => assistantKeywords(db, { ...params, references }, undefined, sample);
  const missing = await run(['9901.00001v3']);
  assert(!missing.proposal);
  assert.deepEqual(missing.report.missing, ['9901.00001v3']);
  const insufficient = await assistantKeywords(db, params, undefined, { ...sample,
    papers: [...papers.slice(0, -1), paper(8, reference.title), { ...reference, id: '9901.00001v2' }] });
  assert(!insufficient.proposal && 'results' in insufficient.report);
  assert.equal(insufficient.report.results.find(row => row.keyword === 'solar')?.independentSupport, 2);
  assert(!(await run(['9901.00002'])).proposal);
  await assert.rejects(assistantKeywords(db, { groups: [groups[0], { keyword: 'LUNAR', context: 'cedar' }] }, undefined, sample), /重复/);
});

test('reference about accelerator kernels excludes unrelated papers about generic agents and mathematical kernels', async t => {
  const db = fixture(t);
  const seed = paper(1, 'Knowledge reuse for GPU kernel evolution');
  const unrelated = [2, 3, 4].map(n => paper(n, 'Knowledge reuse for software agents and Gaussian kernel evolution ' + n));
  const support = [5, 6, 7].map(n => paper(n, 'CUDA kernel evolution ' + n));
  const { report } = await assistantKeywords(db, { references: [seed.id],
    groups: [{ keyword: 'knowledge reuse' }, { keyword: 'kernel evolution' }] }, undefined,
    { ...sample, papers: [seed, ...unrelated, ...support] });
  assert('results' in report);
  assert.deepEqual(report.results.map(row => [row.keyword, row.independentSupport, row.candidateForReview]),
    [['kernel evolution', 3, true], ['knowledge reuse', 0, false]]);
});

test('joint ranking breaks ties with real archive matches and recomputes remaining gains after every choice', () => {
  const policy = { ...loadPaperInterests(), topics: [] };
  const seeds = [paper(1, 'Solar reference')];
  const history = [paper(10, 'Lunar study'), ...seeds, paper(12, 'Solar Reference')];
  const pool = [paper(2, 'Lunar solar'), paper(3, 'Lunar solar systems'), paper(4, 'Solar tide'),
    paper(5, 'Lunar radio'), paper(6, 'Oceanic currents'), paper(7, 'Oceanic storms')];
  const { choices, archiveCount } = compareKeywordGroups(policy, pool,
    ['solar', 'lunar', 'oceanic'].map(term => ({ rule: { terms: [term] } })), [], [history[0]]);
  assert.equal(archiveCount, 1);
  assert.deepEqual(choices.map(r => [r.index, r.distinct]), [[1, 3], [2, 2], [0, 1]]);
  assert.equal(new Set(choices.flatMap(r => r.versionKeys)).size, 6);
  const other = compareKeywordGroups(policy, pool, [{ rule: { terms: ['solar'] }, approved: false }], seeds, history);
  assert.equal(other.choices[0].archived, 0);
  assert(!other.choices[0].checked);
});

test('one unrelated sample blocks a weak group, invented citations and model failures remain unverified', async t => {
  const db = fixture(t);
  const run = (reviewer: ReturnType<typeof createKeywordReviewer>) => assistantKeywords(db, params, undefined, sample, reviewer);
  const mixed = await run(createKeywordReviewer(async (_, input) =>
    decide(input, p => ({ related: !p.title.endsWith('7'), evidence: p.title }))));
  assert(!mixed.proposal && 'results' in mixed.report);
  const weak = mixed.report.results.find(r => r.keyword === 'solar')!;
  assert.equal(weak.counterexample?.id, papers[6].id);
  assert.equal(weak.verifiedSupport, 2);
  assert(!weak.recommended && !weak.reviewIncomplete);
  assert.equal(mixed.report.recommendedAddedVersions, 3);
  for (const reviewer of [createKeywordReviewer(async (_, input) => decide(input, () =>
    ({ related: true, evidence: 'not a real quote' }))), createKeywordReviewer(async () => { throw new Error('offline'); })]) {
    const failed = await run(reviewer);
    assert(!failed.proposal && 'results' in failed.report);
    assert(failed.report.results.every(r => r.reviewIncomplete && !r.recommended));
    assert('reason' in failed.report);
    assert.match(failed.report.reason, /核验未完成/);
  }
});

test('contribution reviewer continues after rejecting early examples and propagates cancellation', async t => {
  const db = fixture(t);
  const extended = { ...sample, papers: [...papers, paper(8, 'Lunar Cedar 8'), paper(9, 'Lunar Cedar 9')] };
  const reviewer = createKeywordReviewer(async (_, input) =>
    decide(input, p => ({ related: !/[23]$/.test(p.title), evidence: p.title })));
  const args = { ...params, groups: [groups[0]] };
  const { report, proposal } = await assistantKeywords(db, args, undefined, extended, reviewer);
  assert(proposal && 'results' in report);
  assert.equal(report.results[0].reviewed, 5);
  assert.equal(report.results[0].verifiedSupport, 3);
  const stop = new AbortController();
  const interrupted = createKeywordReviewer(async () => { stop.abort(); });
  await assert.rejects(assistantKeywords(db, args, stop.signal, extended, interrupted), { name: 'AbortError' });
});

test('assistant tool exposes source references and preserves valid JSON for long multi-paper lookups', async t => {
  const db = fixture(t);
  const original = process.env;
  process.env = { ...original, AI_NEWS_LLM_PROVIDER: 'openai-compatible', AI_NEWS_LLM_MODEL: 'offline',
    AI_NEWS_LLM_BASE_URL: 'https://offline.invalid/v1', AI_NEWS_LLM_API_KEY_ENV: '', AI_NEWS_LLM_API_KEY: '' };
  t.after(() => { process.env = original; });
  let reviews = 0;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const prompt = JSON.parse(String(init.body)).messages[1].content;
    const response = decide(JSON.parse(prompt));
    reviews++;
    return Response.json({ choices: [{ message: { content: JSON.stringify(response) } }] });
  });
  setupPaperIndex(db).save([...papers, ...[20, 21, 22, 23, 24].map(n => paper(n, 'MLIR paper ' + n, 'long text '.repeat(600)))]);
  const evidence = { local: new Map(), web: new Map() };
  const pending: PendingAssistantProposal[] = [];
  const tool = projectTools(db, undefined, evidence, p => pending.push(p)).find(t => t.name === 'compare_paper_keywords')!;
  async function invoke(args: Record<string, unknown>) {
    const block = (await tool.execute('test', args)).content[0];
    assert(block.type === 'text');
    return JSON.parse(block.text);
  }
  const data = await invoke({ references: [20, 21, 22, 23, 24].map(n => '9901.000' + n) });
  assert(data.partial);
  assert.equal(data.references.length, 5);
  assert.equal(evidence.web.get('https://arxiv.org/abs/9901.00020v1').ref, data.coverage[0].ref);
  assert.equal(pending.length, 0);
  const comparison = await invoke({ ...params, apply: false, review: true });
  assert.equal(comparison.recommendedAddedVersions, 0);
  assert.equal(comparison.results[0].verifiedSupport, 3);
  assert.equal(pending.length, 0);
  const report = await invoke(params);
  assert.equal(reviews, 1);
  assert(report.confirmationRequired && report.proposed);
  const example = report.results[0].examples[0];
  assert.equal(evidence.web.get(example.url).ref, example.ref);
  assert.equal(pending.length, 1);
  assert.match(pending[0].confirm(), /tab=papers/);
});

