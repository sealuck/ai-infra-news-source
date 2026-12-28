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
  const result = await assessDailyWithLlm(db, manifest, options, async (_, init) => {
    const data = JSON.parse(JSON.parse(String(init?.body)).messages[1].content);
    assert.deepEqual(data.candidates[0].paperByline, { url, affiliations: ['University A', 'Lab B'], byline: [] });
    return Response.json({ choices: [{ message: { content: JSON.stringify(assessment) } }] });
  });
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
  const result=await assessDailyWithLlm(db,manifest,options,async(_,init)=>{
    const d=JSON.parse(JSON.parse(String(init?.body)).messages[1].content);
    if (++calls===1) return Response.json({choices:[{message:{content:JSON.stringify({entries:[],
      paperExclusions:[{alias:entry.primary,reason:'已有其他入选论文，未在名额内优先选入。'}]})}}]});
    assert.equal(d.repair.primary,entry.primary);
    assert.deepEqual(d.candidates.map((c:{alias:string})=>c.alias),[entry.primary]);
    return Response.json({choices:[{message:{content:JSON.stringify(assessment)}}]});
  });
  assert.equal(calls,2);
  assert.equal(result.assessment.entries.length,1);
  assert('paperExclusions' in result.assessment);
  assert.deepEqual(result.assessment.paperExclusions,[]);
});

test('a silent paper omission reopens only that decision and accepts a reasoned rejection', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedDatabase(db);
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 429 }));
  const options = llmSettings({ AI_NEWS_LLM_MODEL: 'fixture', AI_NEWS_LLM_BASE_URL: 'http://127.0.0.1:1' });
  const { manifest, assessment, entry } = example([current, unrelated], [{ label: '本篇题录', url: current.url }]);
  const alias = manifest.collection.records.find(row => row.record === unrelated)!.alias;
  const reason = '只用现有的编译器测量应用性能。';
  let calls = 0;
  const result = await assessDailyWithLlm(db, manifest, options, async (_, init) => {
    const data = JSON.parse(JSON.parse(String(init?.body)).messages[1].content);
    if (++calls === 1) return Response.json({ choices: [{ message: { content: JSON.stringify(assessment) } }] });
    assert.equal(data.repair.primary, alias);
    assert.deepEqual(data.candidates.map((c: {alias: string}) => c.alias), [alias]);
    const decision = { entries: [], paperExclusions: [{ alias, reason }] };
    return Response.json({ choices: [{ message: { content: JSON.stringify(decision) } }] });
  });
  assert.equal(calls, 2);
  assert.deepEqual(result.assessment.entries.map(e => e.primary), [entry.primary]);
  assert('paperExclusions' in result.assessment);
  assert.deepEqual(result.assessment.paperExclusions, [{ alias, reason }]);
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
  const result = await assessDailyWithLlm(db, manifest, options, async () => {
    calls++;
    return Response.json({ choices: [{ message: { content: JSON.stringify(assessment) } }] });
  });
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
  const result = await assessDailyWithLlm(db, manifest, options, async () =>
    Response.json({ choices: [{ message: { content: JSON.stringify(assessment) } }] }));
  const summary = result.assessment.entries[0].summary;
  assert.deepEqual(summary.background.authors, authors);
  assert.deepEqual(summary.authorAwards?.map(award => award.name), ['Zhe Zhou']);
});

test('the editor sees publication topic restrictions and can decline an out-of-scope paper without forcing a label', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedDatabase(db);
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 429 }));
  const options = llmSettings({ AI_NEWS_LLM_MODEL: 'fixture', AI_NEWS_LLM_BASE_URL: 'http://127.0.0.1:1' });
  const { manifest, entry } = example([current], [{ label: '本篇题录', url: current.url }]);
  let calls = 0;
  const result = await assessDailyWithLlm(db, manifest, options, async (_, init) => {
    const data = JSON.parse(JSON.parse(String(init?.body)).messages[1].content);
    calls++;
    assert(data.paperTopicIds.includes('compiler/mlir'));
    assert(!data.paperTopicIds.includes('hardware'));
    if (data.repair) assert(!data.topics.some((topic: {id: string}) => topic.id === 'hardware'));
    const draft = data.repair ? { entries: [], paperExclusions: [{ alias: entry.primary, reason: '只讨论存储硬件。' }] }
      : { entries: [{ ...entry, topicId: 'hardware' }] };
    return Response.json({ choices: [{ message: { content: JSON.stringify(draft) } }] });
  });
  assert.equal(calls, 2);
  assert.deepEqual(result.assessment.entries, []);
  assert('paperExclusions' in result.assessment);
  assert.deepEqual(result.assessment.paperExclusions, [{ alias: entry.primary, reason: '只讨论存储硬件。' }]);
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
    const assess = () => assessDailyWithLlm(db, manifest, options, async () =>
      Response.json({ choices: [{ message: { content: JSON.stringify(assessment) } }] }));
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
  const { assessment } = await assessDailyWithLlm(db, manifest, options, async (_, init) => {
    const data = JSON.parse(JSON.parse(String(init?.body)).messages[1].content);
    if (calls++) {
      assert.equal(data.repair.primary, wrong.primary);
      assert.deepEqual(data.candidates.map((c: { url: string }) => c.url), [current.url]);
    }
    const draft = { entries: data.repair ? [wrong] : [wrong, valid],
      paperExclusions: [{ alias: wrong.primary, reason: '模型返回了冲突的排除理由' }] };
    return Response.json({ choices: [{ message: { content: JSON.stringify(draft) } }] });
  });
  assert.equal(calls, 3);
  assert.deepEqual(assessment.entries.map(item => item.primary), [valid.primary]);
  assert.equal(publishDaily(db, manifest, assessment).created, 1);
  const reviewed = reviewedPaper(db, loadPaperInterests(db), window.issue);
  assert.equal(reviewed(current.externalId, current.revisionKey), false);
  assert.equal(reviewed(earlier.externalId, earlier.revisionKey), true);
});
