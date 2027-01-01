import assert from 'node:assert/strict';
import { test } from 'node:test';
import { paperProfile } from '../src/app/paper-profile.js';
import { collectPaperByline, paperLinks } from '../src/app/paper-reading.js';

test('byline profiles use signed mappings, remove duplicate departments and never turn lookup failures into biographies',()=>{
  const affiliations=['Alpha University, China','College of Computer, Alpha University, China',
    'School of Computing, National Science Center, Alpha University, China','ORCID: 0000-0000-0000-0000'];
  const signed={url:'https://arxiv.org/html/2501.11111v1',affiliations,byline:[{name:'Li Wei',affiliations:[affiliations[0]]}]};
  const profile=paperProfile(['Li Wei','Ann Beta'],signed,{gap:'arXiv 作者补查超时', authors:[
    {name:'Ann Beta',works:[{title:'Unrelated work',url:'https://example.org',position:1,date:'2021-01-01'}]}]},'2026-01-01');
  assert.deepEqual(profile.affiliations,['Alpha University, China','National Science Center']);
  assert.match(profile.text,/Li Wei/);
  assert.doesNotMatch(profile.text,/通讯作者|超时|补查|Unrelated|ORCID|College of Computer/);
});

test('flattened affiliations are separated only when a versioned PDF preserves the complete original name sequence',async()=>{
  const links=paperLinks('arxiv:2612.12345','v1')!;
  const names=['Alpha Research','Beta Lab','Other University'];
  const result=await collectPaperByline(links,['First Author'],{html:{byline:[{name:'First Author',affiliations:[names.join(' ')]}],sections:[]}},
    {pdf:async()=>({url:'https://arxiv.org/pdf/'+links.key,method:'layout',byline:[],affiliations:names})});
  assert.deepEqual(result.evidence.affiliations,names);
  assert.deepEqual(result.evidence.byline[0].affiliations, []);
  const wrong=await collectPaperByline(links,['First Author'],{html:{byline:[{name:'First Author',affiliations:[names.join(' ')]}],sections:[]}},
    {pdf:async()=>({url:'https://arxiv.org/pdf/2612.12345v2',method:'layout',byline:[],affiliations:names})});
  assert.equal(wrong.errors.length,1);
  assert.deepEqual(wrong.evidence.affiliations,[names.join(' ')]);
});
import { seedDatabase } from '../src/app/config.js';
import { bylineIndex } from '../src/app/byline-index.js';
import { createDailyManifest, prepareDailyPublication, publishDaily } from '../src/app/daily.js';
import { assessDailyWithLlm, llmSettings } from '../src/app/llm-assessment.js';
import { createPaperEvidenceValidator } from '../src/app/paper-evidence.js';
import { reviewedPaper } from '../src/app/paper-decisions.js';
import { sharedExcerpts } from '../src/app/paper-exclusions.js';
import { loadPaperInterests } from '../src/app/paper-interests.js';
import type { SourceRecord } from '../src/app/publication.js';
import { issueWindow } from '../src/core/time.js';
import { openDatabase } from '../src/db/connection.js';

const window = issueWindow('2026-12-11');
const paper = (id: string, version: string, authors: string[]): SourceRecord => ({
  source: 'arxiv', scope: id, externalId: id, revisionKey: version,
  url: 'https://arxiv.org/abs/' + id + version, published: { precision: 'instant', utc: window.from }, submitted: null,
  payload: { title: 'MLIR compiler ' + id, abstract: 'We present an MLIR compiler.', authors },
});
const team = ['First Author', 'Last Author'];
const current = paper('2612.16421', 'v1', team);
const earlier = paper('2609.28724', 'v2', [...team, 'Coauthor']);
const unrelated = paper('2612.10001', 'v1', ['Another Person']);

type EditorInput = {
  candidates: { alias: string; url: string; eventId?: string; paperByline?: unknown; contributionReview?: { verdict: string };
    possibleDuplicates?: unknown[] }[];
  repair?: { primary: string };
  paperTopicIds: string[];
};

// Keep contribution decisions separate from the editorial call counts and retries.
function fixtureEditor(edit: (input: EditorInput) => unknown, choice = 'compiler/mlir'): typeof fetch {
  return async (_, init) => {
    const data = JSON.parse(JSON.parse(String(init?.body)).messages[1].content);
    const draft = data.papers ? {
      paperReviews: data.papers.map(({ alias }: { alias: string }) => ({
        alias, choice, quoteIndex: 0, reason: '直接改进编译器的代码生成。',
      })),
    } : edit(data);
    return Response.json({ choices: [{ message: { content: JSON.stringify(draft) } }] });
  };
}

function example(records: SourceRecord[], links: { label: string; url: string }[]) {
  const manifest = createDailyManifest(window, { records, coverage: [] });
  const primary = manifest.collection.records.find(row => row.record === records[0])!.alias;
  const entry = { primary, references: [] as string[], eventKind: 'paper', topicId: 'compiler/mlir',
    title: 'MLIR 编译器优化', reasonToRead: '编译器研究', summary: {
      digest: '提出新的 MLIR 编译方案。', abstractTranslation: '我们提出了一个 MLIR 编译器。',
      background: { affiliations: [] as string[] }, authorBackground: '署名机构待核实。', researchLinks: links,
      problem: '编译问题。', approach: '多层中间表示。', contributions: ['新编译方案。'],
      results: [{ result: '摘要未报告实测结果。', conditions: '实验条件待核实。' }],
    } };
  return { manifest, entry, assessment: { schemaVersion: 2, manifestHash: manifest.manifestHash, entries: [entry] } };
}

const own = { label: 'Alloy v1 · 论文原文', url: 'https://arxiv.org/html/2612.16421v1#S1' };
const background = { label: 'Canonical Parallel Form v2 · 作者背景', url: earlier.url };

test('publication and the reading index preserve a matching printed roster without changing source metadata', () => {
  for (const version of ['v1', 'v2']) {
    const db = openDatabase(':memory:');
    try {
      seedDatabase(db);
      const original = ['Omar', 'Yunzhao'];
      const record = paper('2612.12345', 'v1', original);
      const { manifest, entry, assessment } = example([record], [{ label: '本篇题录', url: record.url }]);
      Object.assign(entry.summary, { pdfByline: { url: 'https://arxiv.org/pdf/2612.12345' + version,
        authorLine: 'Omar Basit 1 Yunzhao Liu 1' } });
      publishDaily(db, manifest, assessment);
      const expected = version === 'v1' ? ['Omar Basit', 'Yunzhao Liu'] : original;
      assert.deepEqual([...bylineIndex(db).credits.values()][0].authors, expected);
      assert.deepEqual(record.payload.authors, ['Omar', 'Yunzhao']);
    } finally { db.close(); }
  }
});

test('daily assessment keeps paper-level evidence independent of personal affiliations and model guesses', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedDatabase(db);
  const url = current.url.replace('/abs/', '/html/');
  t.mock.method(globalThis, 'fetch', async (source: string) => {
    assert.equal(source, url);
    return new Response('<article class="ltx_document"><span class="ltx_creator">'
      + '<span class="ltx_personname">First Author and Last Author</span>'
      + '<span class="ltx_role_affiliation">University A</span><span class="ltx_role_affiliation">Lab B</span>'
      + '<span class="ltx_role_email">team@example.test</span></span></article>');
  });
  const options = llmSettings({ AI_NEWS_LLM_MODEL: 'fixture', AI_NEWS_LLM_BASE_URL: 'http://127.0.0.1:1' });
  const { manifest, assessment, entry } = example([current], [{ label: '本文署名', url }]);
  entry.summary.background.affiliations = ['Invented Lab'];
  entry.summary.authorBackground = '原文列出了两家机构，未注明作者与机构的对应关系。';
  const result = await assessDailyWithLlm(db, manifest, options, fixtureEditor(data => {
    assert.deepEqual(data.candidates[0].paperByline, { url, affiliations: ['University A', 'Lab B'], byline: [] });
    return assessment;
  }));
  assert.deepEqual(result.assessment.entries[0].summary.background, { authors: team, affiliations: ['University A', 'Lab B'] });
  publishDaily(db,manifest,result.assessment);
  const row=db.prepare('SELECT evidence_json FROM paper_reading').get();
  assert(row);
  assert.deepEqual(JSON.parse(String(row.evidence_json)).html.affiliations,['University A','Lab B']);
  assert.doesNotMatch(result.assessment.entries[0].summary.authorBackground,/Invented Lab|First Author 署名/);
});

test('an invented editorial quota triggers an individual review with the same paper evidence',async t=>{
  const db=openDatabase(':memory:');
  t.after(()=>db.close());
  seedDatabase(db);
  t.mock.method(globalThis,'fetch',async()=>new Response('',{status:429}));
  const options=llmSettings({AI_NEWS_LLM_MODEL:'fixture',AI_NEWS_LLM_BASE_URL:'http://127.0.0.1:1'});
  const {manifest,assessment,entry}=example([current],[{label:'本篇题录',url:current.url}]);
  let calls=0;
  const result=await assessDailyWithLlm(db,manifest,options,fixtureEditor(d=>{
    if (++calls===1) return {entries:[],
      paperExclusions:[{alias:entry.primary,reason:'已有其他入选论文，未在名额内优先选入。'}]};
    assert.equal(d.repair?.primary,entry.primary);
    assert.deepEqual(d.candidates.map(c=>c.alias),[entry.primary]);
    return assessment;
  }));
  assert.equal(calls,2);
  assert.equal(result.assessment.entries.length,1);
  assert('paperExclusions' in result.assessment);
  assert.deepEqual(result.assessment.paperExclusions,[]);
});

test('a DeepSeek writing batch boundary never caps same-direction papers or changes their event IDs', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedDatabase(db);
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 429 }));
  const options = llmSettings({ AI_NEWS_LLM_MODEL: 'fixture', AI_NEWS_LLM_BASE_URL: 'http://127.0.0.1:1' });
  const records = Array.from({ length: 9 }, (_, i) => paper('2612.3100' + i, 'v1', ['Author ' + i]));
  const manifest = createDailyManifest(window, { records, coverage: [] });
  const sizes: number[] = [];
  const result = await assessDailyWithLlm(db, manifest, { ...options, deepseek: true }, fixtureEditor(data => {
    sizes.push(data.candidates.length);
    return { entries: data.candidates.map(candidate => {
      const record = records.find(r => r.url === candidate.url)!;
      assert.equal(candidate.eventId, 'arxiv:' + record.externalId);
      const { entry } = example([record], [{ label: '本篇题录', url: record.url }]);
      return { ...entry, title: entry.title + ' ' + record.externalId, eventId: candidate.eventId };
    }) };
  }));
  assert.deepEqual(sizes, [4, 4, 1]);
  assert.equal(publishDaily(db, manifest, result.assessment).created, records.length);
});

test('Kanon survives priority and topic-similarity exclusions alongside NKI-Agent', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedDatabase(db);
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 429 }));
  const options = llmSettings({ AI_NEWS_LLM_MODEL: 'fixture', AI_NEWS_LLM_BASE_URL: 'http://127.0.0.1:1' });
  const kanon = paper('2612.41831', 'v2', ['InfynAI Kanon Team']);
  const nki = paper('2607.04395', 'v2', ['Junjie Tang', 'Jun Huan', 'Hao Zhou', 'Yuhao Zhang', 'Lin Wang']);
  Object.assign(kanon.payload, { title: 'Kanon: Infrastructure-Level Recursive Self-Improvement for LLM Accelerator Kernels',
    abstract: 'We present Kanon, a recursive self-improving kernel optimizer for Ascend NPUs.' });
  Object.assign(nki.payload, { title: 'NKI-Agent: Domain-Specific Fine-Tuning and Agentic Tool Use for Neuron Kernel Generation',
    abstract: 'We introduce NKI-Agent, a compile-verify-fix agent for NKI kernel generation on AWS Trainium.' });
  const { manifest, entry: first } = example([nki, kanon], [{ label: '本篇题录', url: nki.url }]);
  const { entry: second } = example([kanon], [{ label: '本篇题录', url: kanon.url }]);
  first.title = 'NKI-Agent 生成 Trainium 内核';
  second.title = 'Kanon 搜索昇腾算子调度';
  const reasons = [
    '该文聚焦 Ascend 算子生成、搜索和调优，与既有 NKI-Agent 方向相近。',
    '虽属 Agent 内核生成，但本批优先保留更通用的 MarkFuse 与推理服务条目。',
  ];
  let calls = 0;
  const { assessment } = await assessDailyWithLlm(db, manifest, options, fixtureEditor(data => {
    if (calls === 0) {
      assert.equal(data.candidates.length, 2);
      assert(data.candidates.every(c => c.contributionReview?.verdict === 'direct'));
      for (const candidate of data.candidates) assert.deepEqual(candidate.possibleDuplicates, []);
    } else {
      assert.equal(data.repair?.primary, second.primary);
      assert.deepEqual(data.candidates.map(c => c.url), [kanon.url]);
    }
    const reason = reasons[calls++];
    return reason ? { entries: data.repair ? [] : [first], paperExclusions: [{ alias: second.primary, reason }] }
      : { entries: [second] };
  }, 'compiler/agent-tuning'));
  assert.equal(calls, 3);
  assert.deepEqual(assessment.entries.map(e => e.primary), [first.primary, second.primary]);
  assert('paperExclusions' in assessment);
  assert.deepEqual(assessment.paperExclusions, []);
  assert.equal(publishDaily(db, manifest, assessment).created, 2);
});

test('a duplicate needs a real primary paper, compatible identity and the same contribution in both abstracts', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedDatabase(db);
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 429 }));
  const claim = 'We present a compiler pass that replaces series of loads with a vector transfer.';
  const title = 'MLIR Compiler for Vector Transfers';
  const original = paper('2612.10010', 'v1', team);
  Object.assign(original.payload, { title, abstract: claim + ' We compare three architectures.' });
  const previous = example([original], [{ label: '本篇题录', url: original.url }]);
  publishDaily(db, previous.manifest, previous.assessment);
  const aliasPaper = paper('2612.10011', 'v1', team);
  Object.assign(aliasPaper.payload, { title, abstract: claim });
  const { manifest, entry, assessment } = example([aliasPaper], [{ label: '本篇题录', url: aliasPaper.url }]);
  const duplicate = { alias: entry.primary, reason: '与已报道的向量传输编译优化为同一成果，未增加实验。',
    duplicateOf: 'arxiv:' + original.externalId, sharedContribution: claim };
  for (const change of [{ duplicateOf: 'arxiv:2612.99999' }, { duplicateOf: 'arxiv:' + aliasPaper.externalId },
    { sharedContribution: 'We compare three architectures.' }, { sharedContribution: 'a compiler' },
    { sharedContribution: 'This claim is entirely fabricated and does not appear in either paper.' }]) {
    assert.throws(() => prepareDailyPublication(db, manifest, { ...assessment, entries: [],
      paperExclusions: [{ ...duplicate, ...change }] }), /重复论文/);
  }
  for (const change of [{ authors: ['Other Team'] }, { title: 'MLIR compiler using a different algorithm' }]) {
    const different = { ...aliasPaper, payload: { ...aliasPaper.payload, ...change } };
    const value = createDailyManifest(window, { records: [different], coverage: [] });
    assert.throws(() => prepareDailyPublication(db, value, { ...assessment, manifestHash: value.manifestHash,
      entries: [], paperExclusions: [duplicate] }), /重复论文/);
  }
  const options = llmSettings({ AI_NEWS_LLM_MODEL: 'fixture', AI_NEWS_LLM_BASE_URL: 'http://127.0.0.1:1' });
  const result = await assessDailyWithLlm(db, manifest, options, fixtureEditor(data => {
    assert.deepEqual(data.candidates[0].possibleDuplicates, [{ eventId: duplicate.duplicateOf,
      title, abstract: original.payload.abstract }]);
    return { entries: [], paperExclusions: [duplicate] };
  }));
  assert.equal(publishDaily(db, manifest, result.assessment).created, 0);
  const logged = db.prepare('SELECT review_json FROM paper_decision WHERE paper_id=?').get(aliasPaper.externalId);
  assert.deepEqual(JSON.parse(String(logged?.review_json)).exclusion, duplicate);
});

test('previous versions require evidence of a change, or a verified duplicate on repair', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedDatabase(db);
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 429 }));
  const options = llmSettings({ AI_NEWS_LLM_MODEL: 'fixture', AI_NEWS_LLM_BASE_URL: 'http://127.0.0.1:1' });
  const original = paper('2612.10022', 'v1', team);
  const shared = 'We introduce an MLIR compiler that schedules vector transfers with 68.77% utilization.';
  assert.deepEqual(sharedExcerpts('New wording. ' + shared + ' New results.', 'Old wording: ' + shared), [shared]);
  assert.deepEqual(sharedExcerpts('Shared acronym DSparse', 'DSparse'), []);
  original.payload.abstract = shared;
  const previous = example([original], [{ label: '本篇题录', url: original.url }]);
  publishDaily(db, previous.manifest, previous.assessment);
  const updated = paper(original.externalId, 'v2', team);
  const added = 'The compiler also fuses consecutive tile reductions using a new pass.';
  updated.payload.abstract = shared + ' ' + added;
  const { manifest, entry } = example([updated], [{ label: '本篇题录', url: updated.url }]);
  const eventId = 'arxiv:' + updated.externalId;
  const result = await assessDailyWithLlm(db, manifest, options, fixtureEditor(data => {
    assert.equal(data.candidates[0].eventId, eventId);
    return { entries: [{ ...entry, eventId, newContribution: added,
      summary: { ...entry.summary, versionDelta: '增加相邻归约融合优化。' } }] };
  }));
  assert.equal(prepareDailyPublication(db, manifest, result.assessment).length, 1);
  const draft = result.assessment.entries[0];
  assert.throws(() => prepareDailyPublication(db, manifest, { ...result.assessment,
    entries: [{ ...draft, summary: { ...draft.summary, versionDelta: '利用率提高到 68.77%。' } }] }), /旧版/);
  for (const newContribution of [undefined, shared, 'Fabricated contribution long enough to pass a length check.']) {
    assert.throws(() => prepareDailyPublication(db, manifest, { ...result.assessment,
      entries: [{ ...result.assessment.entries[0], newContribution }] }), /旧版/);
  }
  updated.payload.abstract = shared + ' The same optimization is described in greater detail.';
  const revised = example([updated], [{ label: '本篇题录', url: updated.url }]);
  let calls = 0;
  const review = await assessDailyWithLlm(db, revised.manifest, options, fixtureEditor(data => {
    calls++;
    if (data.repair) return { entries: [], paperExclusions: [{ alias: revised.entry.primary,
      duplicateOf: eventId, sharedContribution: shared, reason: '旧版已报道相同的向量传输调度。' }] };
    return { entries: [{ ...revised.entry, eventId, newContribution: 'The same optimization is described in greater detail.',
      summary: { ...revised.entry.summary, versionDelta: '方法与主要指标一致，未见实质新增。' } }] };
  }));
  assert.equal(calls, 2);
  assert.equal(review.assessment.entries.length, 0);
  assert('paperExclusions' in review.assessment);
  assert.equal(review.assessment.paperExclusions[0].duplicateOf, eventId);
});

test('two DSparse papers cannot be merged on the basis of a shared acronym or a real but unrelated ID', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedDatabase(db);
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 429 }));
  const first = paper('2612.45354', 'v1', ['Jiakun Fan']);
  const second = paper('2612.46644', 'v1', ['Ze Feng']);
  const common = 'We use DSparse to reduce LLM inference latency in speculative decoding with sparse attention.';
  Object.assign(first.payload, { title: 'DSparse: Long-Context KV Retrieval for Parallel Speculative Decoding',
    abstract: common + ' We select four attention heads offline.' });
  Object.assign(second.payload, { title: 'Draft Sparse Attention for Parallel Speculative Decoding',
    abstract: common + ' We reconstruct attention and choose the top keys.' });
  const { manifest, entry: a } = example([first, second], [{ label: '本篇题录', url: first.url }]);
  const { entry: b } = example([second], [{ label: '本篇题录', url: second.url }]);
  const options = llmSettings({ AI_NEWS_LLM_MODEL: 'fixture', AI_NEWS_LLM_BASE_URL: 'http://127.0.0.1:1' });
  const result = await assessDailyWithLlm(db, manifest, options, fixtureEditor(data => {
    if (data.repair) {
      assert.equal(data.repair.primary, b.primary);
      assert.deepEqual(data.candidates[0].possibleDuplicates, []);
      return { entries: [b] };
    }
    return { entries: [a], paperExclusions: [{ alias: b.primary, reason: '同一论文的重复公告。',
      duplicateOf: 'arxiv:2612.45354', sharedContribution: common }] };
  }, 'runtime/serving'));
  assert.equal(publishDaily(db, manifest, result.assessment).created, 2);
});

test('persistent unsupported exclusions remain retryable and do not suppress an accepted neighbour', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedDatabase(db);
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 429 }));
  const options = llmSettings({ AI_NEWS_LLM_MODEL: 'fixture', AI_NEWS_LLM_BASE_URL: 'http://127.0.0.1:1' });
  const { manifest, entry } = example([current, unrelated], [{ label: '本篇题录', url: current.url }]);
  const alias = manifest.collection.records.find(r => r.record === unrelated)!.alias;
  const reasons = ['本条为低优先级备选，本期未选入主表。', '按容量限制未选。', '只用现有的编译器测量应用性能。'];
  let calls = 0;
  const { assessment } = await assessDailyWithLlm(db, manifest, options, fixtureEditor(data => {
    if (calls > 0) {
      assert.equal(data.repair?.primary, alias);
      assert.deepEqual(data.candidates.map(c => c.alias), [alias]);
    }
    return { entries: data.repair ? [] : [entry], paperExclusions: [{ alias, reason: reasons[calls++] }] };
  }));
  assert.equal(calls, 3);
  assert('paperExclusions' in assessment);
  assert.deepEqual(assessment.paperExclusions, []);
  assert.deepEqual(assessment.entries.map(e => e.primary), [entry.primary]);
  assert.equal(publishDaily(db, manifest, assessment).created, 1);
  assert.equal(db.prepare('SELECT outcome FROM paper_decision WHERE paper_id=?').get(unrelated.externalId)?.outcome, 'unexplained');
  const reviewed = reviewedPaper(db, loadPaperInterests(db), window.issue);
  assert.equal(reviewed(current.externalId, current.revisionKey), true);
  assert.equal(reviewed(unrelated.externalId, unrelated.revisionKey), false);
});

test('unresolved editorial refusals alone cannot close an issue as empty', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedDatabase(db);
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 429 }));
  const options = llmSettings({ AI_NEWS_LLM_MODEL: 'fixture', AI_NEWS_LLM_BASE_URL: 'http://127.0.0.1:1' });
  const { manifest, entry } = example([current], [{ label: '本篇题录', url: current.url }]);
  let calls = 0;
  const refuse = fixtureEditor(() => {
    calls++;
    return { entries: [], paperExclusions: [{ alias: entry.primary, reason: '按价值排序未入选。' }] };
  });
  await assert.rejects(assessDailyWithLlm(db, manifest, options, refuse), /保留清单等待重试/);
  assert.equal(calls, 3);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM paper_decision').get()?.n, 0);
});

test('a silent paper omission reopens only that decision and retains both independently reviewed contributions', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedDatabase(db);
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 429 }));
  const options = llmSettings({ AI_NEWS_LLM_MODEL: 'fixture', AI_NEWS_LLM_BASE_URL: 'http://127.0.0.1:1' });
  const { manifest, assessment, entry } = example([current, unrelated], [{ label: '本篇题录', url: current.url }]);
  const missing = example([unrelated], [{ label: '本篇题录', url: unrelated.url }]).entry;
  let calls = 0;
  const result = await assessDailyWithLlm(db, manifest, options, fixtureEditor(data => {
    if (++calls === 1) return assessment;
    assert.equal(data.repair?.primary, missing.primary);
    assert.deepEqual(data.candidates.map(c => c.alias), [missing.primary]);
    return { entries: [missing] };
  }));
  assert.equal(calls, 2);
  assert.deepEqual(result.assessment.entries.map(e => e.primary), [entry.primary, missing.primary]);
  assert('paperExclusions' in result.assessment);
  assert.deepEqual(result.assessment.paperExclusions, []);
});

test('unavailable affiliations add a specific disclosure without losing supported author history or retrying the model', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedDatabase(db);
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 429 }));
  const options = llmSettings({ AI_NEWS_LLM_MODEL: 'fixture', AI_NEWS_LLM_BASE_URL: 'http://127.0.0.1:1' });
  const { manifest, assessment, entry } = example([current], [{ label: '本篇题录', url: current.url }]);
  entry.summary.authorBackground = '第一作者为 First Author。';
  let calls = 0;
  const result = await assessDailyWithLlm(db, manifest, options, fixtureEditor(() => {
    calls++;
    return assessment;
  }));
  assert.equal(calls, 1);
  assert.equal(result.assessment.entries[0].summary.authorBackground, '第一作者为 First Author。 署名机构待核实。');
});

test('award matching uses the complete byline even when the editorial preview stops at 20 authors', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedDatabase(db);
  const authors = [...Array.from({ length: 20 }, (_, i) => 'Example Author ' + i), 'Zhe Zhou'];
  const record = paper('2612.16421', 'v1', authors);
  record.payload.history = [{ version: 'v1', submittedAt: window.from }];
  t.mock.method(globalThis, 'fetch', async (source: string | URL) => {
    if (String(source).includes('openalex.org')) return new Response('', { status: 429 });
    return new Response('<article class="ltx_document">' + authors.map(name =>
      '<span class="ltx_creator"><span class="ltx_personname">' + name + '</span>'
      + '<span class="ltx_role_affiliation">Peking University</span>'
      + (name === 'Zhe Zhou' ? '<span class="ltx_role_email">zhouzhe956@pku.edu.cn</span>' : '') + '</span>'
    ).join('') + '</article>');
  });
  const options = llmSettings({ AI_NEWS_LLM_MODEL: 'fixture', AI_NEWS_LLM_BASE_URL: 'http://127.0.0.1:1' });
  const { manifest, entry, assessment } = example([record], [{ label: '本篇题录', url: record.url }]);
  entry.summary.authorBackground = '论文署名北京大学。';
  const result = await assessDailyWithLlm(db, manifest, options, fixtureEditor(() => assessment));
  const summary = result.assessment.entries[0].summary;
  assert.deepEqual(summary.background.authors, authors);
  assert.deepEqual(summary.authorAwards?.map(award => award.name), ['Zhe Zhou']);
});

test('the reviewed direction prevails when an editor returns an out-of-scope topic', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedDatabase(db);
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 429 }));
  const options = llmSettings({ AI_NEWS_LLM_MODEL: 'fixture', AI_NEWS_LLM_BASE_URL: 'http://127.0.0.1:1' });
  const { manifest, entry } = example([current], [{ label: '本篇题录', url: current.url }]);
  let calls = 0;
  const result = await assessDailyWithLlm(db, manifest, options, fixtureEditor(data => {
    calls++;
    assert(data.paperTopicIds.includes('compiler/mlir'));
    assert(!data.paperTopicIds.includes('hardware'));
    assert.equal(data.candidates[0].contributionReview?.verdict, 'direct');
    return { entries: [{ ...entry, topicId: 'hardware' }] };
  }));
  assert.equal(calls, 1);
  assert.deepEqual(result.assessment.entries.map(e => e.topicId), ['compiler/mlir']);
  assert('paperExclusions' in result.assessment);
  assert.deepEqual(result.assessment.paperExclusions, []);
  assert.equal(publishDaily(db, manifest, result.assessment).created, 1);
});

test('legacy imports allow unversioned primary URLs but not swapped paper numbers or revisions', () => {
  const validate = createPaperEvidenceValidator([current, earlier]);
  validate({ ...current, url: 'https://arxiv.org/abs/2612.16421' }, undefined);
  assert.throws(() => validate({ ...current, url: earlier.url }, undefined), /当前版本/);
  assert.throws(() => validate({ ...current, url: 'https://arxiv.org/pdf/2612.16421v2.pdf' }, undefined), /当前版本/);
});

test('paper publication requires the exact revision even for papers with overlapping authors', () => {
  const db = openDatabase(':memory:');
  try {
    for (const links of [
      [{ label: '署名依据', url: earlier.url }],
      [{ label: '论文题录', url: 'https://arxiv.org/abs/2612.16421v2' }],
      [{ label: '论文原文', url: 'https://example.org/abs/2612.16421v1' }],
      [own, { label: '作者署名', url: earlier.url }],
      [own, { label: '本篇论文署名', url: 'https://example.org/old' }],
      [own, { label: '作者背景', url: unrelated.url }],
    ]) {
      const { manifest, assessment } = example([current, earlier, unrelated], links);
      assert.throws(() => publishDaily(db, manifest, assessment), /署名|当前版本|作者背景/);
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM daily_report').get()?.n, 0);
  } finally { db.close(); }
});

test('publication keeps a related paper as background, another version as a comparison, and external award evidence', () => {
  const db = openDatabase(':memory:');
  try {
    const award = { label: '获奖论文名单', url: 'https://example.org/awards' };
    const work = { label: 'FAST 2026 Cylon 论文与署名', url: 'https://www.usenix.org/conference/fast26/presentation/yoon' };
    const earlierByline = { label: '港科大 KVDrive 前作和署名', url: 'https://researchportal.hkust.edu.hk/en/publications/kvdrive' };
    const links = [own, background, award, work, earlierByline];
    const { manifest, assessment } = example([current, earlier], links);
    const previous = example([earlier, current], [
      { label: 'CPF v2 原文及作者署名', url: 'https://arxiv.org/pdf/2609.28724v2.pdf' },
      { label: 'CPF 首版', url: 'https://arxiv.org/abs/2609.28724v1' },
    ]).entry;
    assessment.entries.push(previous);
    const prepared = prepareDailyPublication(db, manifest, assessment);
    assert.deepEqual(prepared[0].summary.researchLinks, links);
    assert.deepEqual(prepared[1].summary.researchLinks, previous.summary.researchLinks);
    assert.equal(publishDaily(db, manifest, assessment).created, 2);
  } finally { db.close(); }
});

test('the model cannot borrow a batch neighbour’s byline or invent affiliations when no byline was read', async t => {
  const db = openDatabase(':memory:');
  try {
    seedDatabase(db);
    const options = llmSettings({ AI_NEWS_LLM_MODEL: 'fixture', AI_NEWS_LLM_BASE_URL: 'http://127.0.0.1:1' });
    t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 429 }));
    const { manifest, assessment, entry } = example([current, earlier], [{ label: '署名依据', url: earlier.url }]);
    const other = example([earlier], [{ label: '署名依据', url: current.url }]).entry;
    const assess = () => assessDailyWithLlm(db, manifest, options, fixtureEditor(({ repair }) =>
      ({ entries: [...assessment.entries, other].filter(item => !repair || item.primary === repair.primary) })));
    await assert.rejects(assess(), /署名|未提供|当前版本/);
    entry.summary.researchLinks = [{ label: '本篇题录', url: current.url }, background];
    entry.summary.background.affiliations = ['Invented Lab'];
    entry.summary.authorBackground = '本篇署名 Invented Lab。';
    const result = await assess();
    const summary = result.assessment.entries[0].summary;
    assert.deepEqual(summary.background.affiliations, []);
    assert.doesNotMatch(summary.authorBackground, /Invented/);
    assert.match(summary.authorBackground, /暂未核实/);
    assert.deepEqual(summary.researchLinks, entry.summary.researchLinks);
  } finally { db.close(); }
});

test('a persistent byline mismatch leaves that paper retryable without suppressing a valid neighbour', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedDatabase(db);
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 429 }));
  const options = llmSettings({ AI_NEWS_LLM_MODEL: 'fixture', AI_NEWS_LLM_BASE_URL: 'http://127.0.0.1:1' });
  const { manifest, entry: wrong } = example([current, earlier], [{ label: '署名依据', url: earlier.url }]);
  const { entry: valid } = example([earlier, current], [{ label: '本篇题录', url: earlier.url }]);
  let calls = 0;
  const { assessment } = await assessDailyWithLlm(db, manifest, options, fixtureEditor(data => {
    if (calls++) {
      assert.equal(data.repair?.primary, wrong.primary);
      assert.deepEqual(data.candidates.map(c => c.url), [current.url]);
    }
    return { entries: data.repair ? [wrong] : [wrong, valid],
      paperExclusions: [{ alias: wrong.primary, reason: '模型返回了冲突的排除理由' }] };
  }));
  assert.equal(calls, 3);
  assert.deepEqual(assessment.entries.map(item => item.primary), [valid.primary]);
  assert.equal(publishDaily(db, manifest, assessment).created, 1);
  const reviewed = reviewedPaper(db, loadPaperInterests(db), window.issue);
  assert.equal(reviewed(current.externalId, current.revisionKey), false);
  assert.equal(reviewed(earlier.externalId, earlier.revisionKey), true);
});
