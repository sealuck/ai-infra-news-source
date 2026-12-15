import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { applySetup, saveSetupDraft, setupKeywordChoice, setupSelection, setupSnapshot } from '../src/app/collection-setup.js';
import { seedDatabase } from '../src/app/config.js';
import { assertPaperKeywordEvidence, keywordReplayStats, keywordReplayText, verifyPaperTopic, type keywordHistory } from '../src/app/paper-backtest.js';
import { loadPaperInterests, matchPaperInterest, paperTopicChange, savePaperTopic, storePaperRule } from '../src/app/paper-interests.js';
import { searchSetupOpenAlex } from '../src/app/setup-discovery.js';
import { hash } from '../src/core/json.js';
import { openDatabase } from '../src/db/connection.js';
import { createReviewServer } from '../src/web/server.js';

const id = 'compiler/mlir';
const terms = 'fixture kernel';
const contexts = ['horizontal fusion', 'co-executed'];
const papers = ['CUDA', 'Triton', 'Ascend'].map((device, index) => ({
  id: '9901.9000' + index + 'v1', title: device + ' fixture kernel development', abstract: 'We propose a new scheduler.',
}));
const unavailable: typeof keywordHistory = async () => ({ papers: new Map(), incomplete: true });
const fixture = (t: TestContext, fields: Partial<Parameters<typeof storePaperRule>[4]> = {}) => {
  const db = openDatabase(':memory:');
  seedDatabase(db);
  t.after(() => db.close());
  storePaperRule(db, id, id, undefined, { enabled: true, terms: [terms], requiresAny: contexts, ...fields });
  const current = () => loadPaperInterests(db).topics.find(topic => topic.id === id)!;
  const edit = (requiresAny = '', extra: Record<string,string> = {}) => new URLSearchParams({
    id, version: hash(current()), terms, requiresAny, ...extra,
  });
  return { db, edit, current };
};

test('clearing the last required context must not bypass verification', async t => {
  const { db, edit } = fixture(t);
  assert.equal(paperTopicChange(db, edit()).checks.length, 1);
  assert.throws(() => savePaperTopic(db, edit()), /验证/);
  const failed = await verifyPaperTopic(db, edit(), { history: unavailable });
  assert.equal(failed.incomplete, true);
  assert.throws(() => assertPaperKeywordEvidence(failed), /未完成/);
});

test('restoring an unchanged disabled keyword group checks its evidence again', async t => {
  const { db, edit } = fixture(t, { enabled: false });
  const form = edit(contexts.join('\n'), { action: 'enable' });
  assert.throws(() => savePaperTopic(db, form), /验证/);
  const result = await verifyPaperTopic(db, form, { history: unavailable });
  assert(!result.proof);
});

test('setup cannot reactivate a paused group or save it a second time under a different name', t => {
  const { db, current } = fixture(t, { enabled: false });
  for (const term of ['MLIR 与 Dialect', 'Different name']) {
    const snapshot = setupSnapshot(db);
    const keyword = { term, rule: { terms: [terms], requiresAny: [...contexts].reverse() },
      aliases: [], validated: true, independent: 3 };
    saveSetupDraft(db, 'reactivation', setupSelection(snapshot), {
      keywords: [keyword], checked: [], suggestedRepositories: [], discoveryCoverage: [],
    } as unknown as Parameters<typeof saveSetupDraft>[3]);
    const applied = applySetup(db, new URLSearchParams({ version: snapshot.version, setupDraft: 'reactivation', keyword: setupKeywordChoice(keyword) }));
    assert.equal(applied.skippedRules, 1);
    assert.equal(current().enabled, false);
    assert.equal(loadPaperInterests(db).topics.filter(topic => topic.terms.includes(terms)).length, 1);
  }
});

test('OpenAlex errors are distinguishable from completed searches with no results', async () => {
  let failed = false;
  const failure = () => { failed = true; };
  await searchSetupOpenAlex([terms], async () => '{"results":[]}', [], failure);
  assert(!failed);
  await searchSetupOpenAlex([terms], async () => { throw new Error('network timeout'); }, [], failure);
  assert(failed);
});

const sample = (rows = papers) => ({ papers: rows, rssDates: [], manifestDates: [], unavailable: 0 });

test('reordering is a no-op, removing one of several contexts only narrows and does not use the network', async t => {
  const { db, edit } = fixture(t);
  const never: typeof keywordHistory = async () => assert.fail('No external history needed');
  const options = { history: never, sample: sample(contexts.map((word, i) => ({
    id: '9912.3000' + i, title: terms + ' for ' + word, abstract: '',
  }))) };
  const reordered = await verifyPaperTopic(db, edit('Co-executed\nHorizontal fusion'), options);
  assert.equal(reordered.comparison, undefined);
  assert(reordered.proof);
  const narrowed = await verifyPaperTopic(db, edit(contexts[0]), options);
  assert(narrowed.proof);
  assert.equal(narrowed.results.length, 0);
  assert.equal(narrowed.comparison?.lost.length, 1);
  assert.equal(narrowed.comparison?.hits.length, 0);
  const expanded = paperTopicChange(db, edit(contexts[0] + '\nNPU'));
  assert.deepEqual(expanded.checks.map(c => c.label), ['语境 NPU']);
  assert.throws(() => savePaperTopic(db, edit(), narrowed.proof), /验证/);
});

test('new and lost hits reflect rule changes and title and contribution evidence is counted separately', async t => {
  const { db, edit } = fixture(t);
  storePaperRule(db, 'compiler', 'compiler', undefined, { enabled: true, terms: ['Ascend fixture kernel'] });
  const old = { id: '9912.20001', title: 'Fixture kernel for horizontal fusion', abstract: '' };
  const background = { id: '9912.20002', title: 'Unrelated', abstract: 'A fixture kernel is often used for scheduling. We present something else.' };
  const excluded = { id: '9912.20003', title: 'Fixture kernel for horizontal fusion on GPUs', abstract: '' };
  const result = await verifyPaperTopic(db, edit(), {
    sample: sample([old, background, excluded, ...papers]), history: unavailable,
  });
  assert.equal(result.comparison?.lost.length, 0);
  assert.equal(result.comparison?.hits.length, 4);
  assert.equal(result.comparison?.strong, 3);
  assert.equal(result.comparison?.newEligible, 3);
  assert.match(keywordReplayText(keywordReplayStats(result)), /新增中 3 个此前未被其他组命中/);
  assert.deepEqual(result.results[0].samples.slice(0, 3), papers);
  assert(!result.results[0].samples.some(paper => paper.id === background.id));
  assert(result.proof);
  assert.equal(savePaperTopic(db, edit(), result.proof), id);
  assert.equal(paperTopicChange(db, edit()).checks.length, 0);
});

test('artifact requirements and excluded reference papers apply both locally and to external evidence', async t => {
  const reference = papers[0];
  const { db, edit } = fixture(t, { artifact: 'accelerator-kernel', references: [reference] });
  const noise = [
    { id: '9950.20001', title: 'A mathematical fixture kernel for classification', abstract: 'We propose a kernel method.' },
    { id: reference.id.replace('v1', 'v2'), title: 'CUDA fixture kernel, renamed', abstract: '' },
    { id: 'W76543', title: reference.title.toUpperCase(), abstract: '' },
    { id: '9950.20002', title: 'Fixture kernel regression', abstract: 'NPU technology offers promise. We propose a new covariance function.' },
  ];
  const rows = [reference, ...papers.slice(1), ...noise];
  const result = await verifyPaperTopic(db, edit(), { sample: sample(rows),
    history: async () => ({ papers: new Map([[terms, rows]]), incomplete: false }) });
  assert.equal(result.comparison?.hits.length, 2);
  assert.equal(result.comparison?.considered, 4);
  assert.equal(result.results[0].samples.length, 2);
  assert(!result.proof);
  assert.throws(() => savePaperTopic(db, edit()), /验证/);
  assert.equal(paperTopicChange(db, edit(contexts.join('\n'), {artifact: ''})).checks.length, 1);
});

test('a timeout is marked incomplete and cancellation is preserved', async t => {
  const { db, edit } = fixture(t);
  const history: typeof keywordHistory = async () => { throw new DOMException('Request timeout', 'TimeoutError'); };
  const result = await verifyPaperTopic(db, edit(), { history, sample: sample([]) });
  assert(!result.proof);
  assert(result.incomplete);
  assert.throws(() => assertPaperKeywordEvidence(result), /部分历史检索未完成/);
  await assert.rejects(verifyPaperTopic(db, edit(), { signal: AbortSignal.abort(), history, sample: sample([]) }), {name:'AbortError'});
});

test('settings show a server-generated replay after saving and a distinct failure when verification is incomplete', async t => {
  const { db, edit, current } = fixture(t);
  let fail = true;
  const server = createReviewServer(db, 0, { enrichWatchAuthors: false,
    paperKeywordHistory: async () => ({ papers: new Map([[terms, fail ? [] : papers]]), incomplete: fail }) }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const post = () => fetch(origin + '/configure?tab=papers', { method: 'POST', headers: { Origin: origin }, body: edit() });
  try {
    const failed = await post();
    assert.equal(failed.status, 400);
    assert.match(await failed.text(), /历史检索未完成/);
    assert.deepEqual(current().requiresAny, contexts);
    fail = false;
    const saved = await post();
    assert.equal(saved.status, 200);
    const html = await saved.text();
    assert.match(html, /已通过验证并保存/);
    assert.match(html, /本组新增命中 \d+ 个，减少 \d+ 个|暂无本地回放样本/);
    assert.match(html, /至少有 3 篇独立论文支持/);
    assert.deepEqual(current().requiresAny, []);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

// Short regression excerpts and paraphrases, not a benchmark of general retrieval precision.
const knownPapers = [
  { id: '2610.14740v2', title: 'TileCas: Cascading Kernel Development Across Programming Abstractions',
    abstract: 'We investigate abstractions for machine-driven programming through GPU and AI-accelerator kernel generation. '
      + 'In this paper, we present TileCas, a unified, pluggable interface that enables coding agents to develop kernels across multiple editable abstraction levels.' },
  { id: '2608.12629v1', title: 'CAKE: Compiler-Agent Co-Design for Frontier Kernel Evolution',
    abstract: 'We present CAKE, a compiler-agent co-design in which agents author CAKE IR, a typed, hardware-explicit schedule representation.' },
  { id: '2610.31034v1', title: 'CANNBot-CAKE: Collaborative Agentic Kernel Evolution for Ascend NPU',
    abstract: 'We thus present CAKE, a CANN-native system for deployable custom operators that combines adaptive multi-DSL routing, '
      + 'separate Generation and Evolution modes, and reviewed knowledge reuse through CAKE Book and a Self-Evolving Agent.' },
  { id: '2611.36857v2', title: 'QiMeng-TheoremV: Agentic Theorem Proving with Speculated IRs for Large-Scale RTL Formal Verification',
    abstract: 'We present TheoremV, an agentic framework that proves functional equivalence for RTL designs. A Yosys-based RTL-to-Lean compiler supports the proof.' },
  { id: 'control-agent', title: 'AgentEvolver: Towards Efficient Self-Evolving Agent System',
    abstract: 'We propose knowledge reuse for agent training.' },
  { id: 'control-math', title: 'Kernel evolution in Gaussian processes',
    abstract: 'We propose a covariance estimator for adaptive classification.' },
  { id: 'control-background', title: 'Database maintenance',
    abstract: 'Prior work uses coding agents for GPU kernels. We present a new indexing technique.' },
];
test('TileCas and both CAKE papers match their actual groups, unrelated kernels and hardware proofs stay out', async t => {
  const { db } = fixture(t);
  const expected = [[knownPapers[0]], [knownPapers[1], knownPapers[2]], [knownPapers[2]]];
  const groups = [['coding agent','kernel'], ['kernel evolution',''], ['knowledge reuse','agent']];
  for (const [i,[term,context]] of groups.entries()) {
    const form = new URLSearchParams({ label: 'Reference group ' + i, terms: term, requiresAny: context, artifact: 'accelerator-kernel' });
    const { rules } = paperTopicChange(db, form);
    const policy = { enabled: true, topics: [{ ...rules, id }], excludeTerms: [] };
    const matched = knownPapers.filter(p => matchPaperInterest(p, policy).eligible);
    assert.deepEqual(matched, expected[i], term);
    const result = await verifyPaperTopic(db, form, { sample: sample(knownPapers), history: unavailable });
    assert.deepEqual(result.results[0].samples, matched);
    assert.deepEqual(result.comparison?.hits.map(hit => hit.id).sort(), matched.map(hit => hit.id).sort());
    assert(!result.proof);
  }
  assert(!matchPaperInterest(knownPapers[3]).eligible);
});


