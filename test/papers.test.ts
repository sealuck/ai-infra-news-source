import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectInterestPapers, linkedArxivIds, paperRss, paperSearchPage } from '../src/collectors/paper-search.js';
import { loadPaperInterests, matchPaperInterest, resolvePaperTracking, type PaperTracking } from '../src/app/paper-interests.js';
import { createDailyManifest, prepareDailyPublication, publishDaily, reviewDaily } from '../src/app/daily.js';
import { hash } from '../src/core/json.js';
import { paperCareer } from '../src/collectors/paper-career.js';
import { applyPaperRepairs, pendingPaperRepairs } from '../src/app/paper-repair.js';
import { screenNews } from '../src/app/news-policy.js';
import { importDigests } from '../src/app/import-digests.js';
import { listItems } from '../src/app/queries.js';
import { decide } from '../src/app/review.js';
import { issueWindow } from '../src/core/time.js';
import { openDatabase } from '../src/db/connection.js';
import type { SourceRecord } from '../src/app/publication.js';

const window = issueWindow('2026-11-24');
const abs = (id: string, title: string) => '<meta name="citation_arxiv_id" content="' + id + 'v1"><meta name="citation_title" content="' + title
  + '"><meta property="og:description" content="We introduce an MLIR compiler."><meta name="citation_author" content="Niansong Zhang">'
  + '<div class="submission-history"><strong>[v1]</strong> Mon, 23 Nov 2026 12:00:00 UTC (1 MB)</div>';
const record = (id: string, title: string, abstract: string, source = 'arxiv'): SourceRecord => ({
  source, scope: source === 'x' ? 'niansong_zhang' : id, externalId: id, revisionKey: 'v1',
  url: source === 'x' ? 'https://x.com/niansong_zhang/status/123' : 'https://arxiv.org/abs/' + id + 'v1',
  published: { precision: 'instant', utc: '2026-11-23T12:00:00.000Z' }, submitted: null,
  payload: { title, abstract, text: abstract },
});

test('paper interests stay separate from broad news and do not bypass scope for followed authors', () => {
  const tracking = resolvePaperTracking();
  assert.deepEqual(tracking.authors, ['Niansong Zhang', 'Tianqi Chen']);
  assert(tracking.linkScopes.some(scope => scope.source === 'github-release' && scope.scope === 'iree-org/iree'));
  assert(matchPaperInterest({ title: 'A New MLIR Dialect', abstract: 'Hardware lowering' }).eligible);
  assert(matchPaperInterest({ title: 'GPU Kernel Optimization', abstract: 'We introduce a search procedure.' }).eligible);
  const unrelated = { title: 'Runtime KV Cache Eviction', abstract: 'Existing compilers provide code generation for inference. We introduce a runtime cache eviction strategy for serving large language models.' };
  assert.equal(matchPaperInterest(unrelated).eligible, false);
  assert.equal(matchPaperInterest({ title: 'Geographical Dialects', abstract: 'We introduce a dialect survey.' }).eligible, false);
  assert.equal(matchPaperInterest({ title: 'Lowering Carbon Emissions', abstract: 'We propose a strategy for lowering emissions.' }).eligible, false);
  assert.equal(matchPaperInterest({ title: 'Code Generation with Language Models', abstract: 'We present a code generation benchmark for web applications.' }).eligible, false);
  const linearLayouts = matchPaperInterest({ title: 'Linear Layouts: Robust Code Generation of Efficient Tensor Computation Using F2', abstract: '' });
  assert(linearLayouts.topics.includes('compiler/layout'));
  assert(linearLayouts.topics.includes('compiler/codegen'));
  assert(matchPaperInterest({ title: 'A Simplified Layout Algebra for GPU Kernels', abstract: '' }).topics.includes('compiler/layout'));
  assert(matchPaperInterest({ title: 'Retargetable Compilation for Tensor Kernels via a Unified Layout Abstraction', abstract: '' }).topics.includes('compiler/layout'));
  assert(!matchPaperInterest({ title: 'ECDQC: Efficient Compilation for Distributed Quantum Computing with Linear Layout', abstract: '' }).topics.includes('compiler/layout'));
  assert.equal(matchPaperInterest({ title: 'Linear Layouts for Graph Drawing', abstract: 'We propose a layout conversion method for visualizing graphs.' }).eligible, false);
  assert.equal(screenNews(record('post', 'New model weights', 'A new model release', 'x')).eligible, true);
  const custom = structuredClone(loadPaperInterests());
  custom.topics = [{ id: 'compiler/mlir', enabled: true, terms: ['MLIR'] }];
  assert.equal(matchPaperInterest({ title: 'A general compiler', abstract: 'Compiler study' }, custom).eligible, false);
});


test('RSS discovery reads metadata only for papers that pass the local interest filter', async () => {
  const interests = structuredClone(loadPaperInterests());
  interests.channels.authors.enabled = false;
  interests.channels.links.enabled = false;
  interests.retrieval.requestIntervalMs = 0;
  const rss = '<rss><channel><pubDate>Tue, 24 Nov 2026 00:00:00 +0000</pubDate>'
    + '<item><guid>oai:arXiv.org:2611.10001v1</guid><title>MLIR Compiler</title><description>Abstract: We present an MLIR compiler.'
    + '</description><dc:creator>Niansong Zhang</dc:creator></item>'
    + '<item><guid>oai:arXiv.org:2611.10002v1</guid><title>Fast Serving</title><description>Abstract: We present a cache.'
    + '</description><dc:creator>Other Author</dc:creator></item></channel></rss>';
  assert.equal(paperRss(rss).rows.length, 2);
  const calls: string[] = [];
  const result = await collectInterestPapers({ interests, authors: [], linkScopes: [] }, window, Promise.resolve([]), async url => {
    calls.push(url);
    if (url.includes('rss.arxiv.org')) return rss;
    return abs('2611.10001', 'MLIR Compiler');
  });
  assert.equal(calls.length, 2);
  assert.match(calls[1], /2611\.10001v1$/);
  assert.equal(result.records[0].externalId, '2611.10001');
  assert.equal(result.records[0].published.precision === 'instant' && result.records[0].published.utc, '2026-11-23T12:00:00.000Z');
  assert.equal(result.coverage[0].status, 'partial');
});

test('dated search keeps precise revision evidence and records gaps rather than guessing dates', async () => {
  const interests = structuredClone(loadPaperInterests());
  interests.channels.links.enabled = true;
  interests.channels.links.pages = [];
  interests.channels.links.paperIds = ['2611.10003v2'];
  interests.topics = [{ id: 'compiler/mlir', enabled: true, terms: ['MLIR'] }];
  interests.retrieval = { ...interests.retrieval, maxPages: 1, requestIntervalMs: 0 };
  const html = '<h1>Showing 1–50 of 52 results</h1><li class="arxiv-result"><p class="title is-5 mathjax">MLIR Compiler</p>'
    + '<p class="authors"><a href="#">Niansong Zhang</a></p><span class="abstract-full mathjax" id="2611.10001v1-abstract-full">'
    + 'We present an MLIR <span class="search-hit">compiler</span>. <a class="is-size-7">Less</a></span>'
    + '<p><span>Submitted</span> 23 November, 2026; </p></li>';
  assert.equal(paperSearchPage(html).total, 52);
  assert.equal(paperSearchPage(html).rows[0].abstract, 'We present an MLIR compiler .');
  const calls: string[] = [];
  const result = await collectInterestPapers({ interests, authors: ['Niansong Zhang'], linkScopes: [] }, window, Promise.resolve([]), async url => {
    calls.push(url);
    if (url.includes('rss.arxiv.org')) return '<rss><channel><pubDate>Tue, 01 Dec 2026 00:00:00 +0000</pubDate></channel></rss>';
    if (url.includes('/search/')) return html;
    if (url.endsWith('10003v2')) return abs('2611.10003', 'MLIR Compiler').replace('10003v1', '10003v2')
      .replace('(1 MB)</div>', '(1 MB) <strong>[v2]</strong> Tue, 24 Nov 2026 01:00:00 UTC</div>');
    return abs('2611.10001', 'MLIR Compiler');
  });
  assert.equal(calls.filter(url => url.endsWith('10001v1')).length, 1);
  assert.deepEqual(result.records.map(row => row.externalId), ['2611.10001']);
  assert.deepEqual((result.records[0].payload.discoveredBy as { channel: string }[]).map(origin => origin.channel).sort(), ['authors', 'topics']);
  assert(result.coverage.every(row => row.status === 'partial'));
  assert.deepEqual(linkedArxivIds('https://papers.cool/arxiv/2611.10003 https://arxiv.org/pdf/2611.10003v2.pdf'), ['2611.10003', '2611.10003v2']);
});

test('paper publication cannot bypass interest restrictions but ordinary model news remains eligible', () => {
  const compiler = record('2611.10001', 'MLIR Compiler', 'We introduce an MLIR compiler.');
  const runtime = record('2611.10002', 'Fast Serving', 'We introduce a runtime KV cache strategy.');
  const post = record('post', 'New Model Weights', 'We release new model weights.', 'x');
  const manifest = createDailyManifest(window, { records: [compiler, runtime, post], coverage: [] });
  const review = reviewDaily(manifest, 100);
  assert.equal(review.filtered.length, 1);
  assert.equal(review.filtered[0].rule, 'paper-outside-interests');
  assert.equal(review.sources.x.total, 1);
  const selected = (paper: SourceRecord) => ({ primary: manifest.collection.records.find(item => item.record === paper)!.alias,
    eventKind: 'paper', topicId: 'compiler/mlir', title: 'MLIR 编译器', reasonToRead: '编译器研究', summary: { digest: '研究 MLIR 的编译方案。', reviewDepth: 'brief' } });
  const assessment = { schemaVersion: 1, manifestHash: review.manifestHash, paperPolicyHash: review.paperPolicy.hash, entries: [selected(runtime)] };
  const db = openDatabase(':memory:');
  try {
    assert.throws(() => publishDaily(db, manifest, assessment), /outside configured interests/);
    assert.equal(publishDaily(db, manifest, { ...assessment, entries: [selected(compiler)] }).created, 1);
    assert.throws(() => publishDaily(db, manifest, { ...assessment, paperPolicyHash: 'obsolete' }), /Paper interests changed/);
  } finally { db.close(); }
});

test('standard paper publication binds the complete translation to its original revision', () => {
  const paper = record('2611.10001', 'An MLIR compiler', 'We introduce an MLIR compiler.');
  paper.payload.authors = ['Niansong Zhang'];
  const manifest = createDailyManifest(window, { records: [paper], coverage: [] });
  const db = openDatabase(':memory:');
  try {
    const review = reviewDaily(manifest, 10);
    const verified = {
      digest: '论文介绍一个 MLIR 编译器。', abstractTranslation: '我们提出了一个 MLIR 编译器。',
      background: { affiliations: [] }, authorBackground: '作者以原文题录为准，署名机构和代表作待核实。',
      researchLinks: [{ label: '论文题录', url: paper.url }], problem: '论文关注编译问题。',
      approach: '使用多层中间表示。', contributions: ['给出编译方案。'],
      results: [{ result: '摘要未报告实测结果。', conditions: '实验条件待核实。' }],
    };
    const entry = { primary: manifest.collection.records[0].alias, eventKind: 'paper',
      topicId: 'compiler/mlir', title: '新的 MLIR 编译器', reasonToRead: '编译器实现', summary: verified };
    const assessment = { schemaVersion: 2, manifestHash: review.manifestHash, entries: [entry] };
    const incomplete = { ...assessment, entries: [{ ...entry, summary: { ...verified, abstractTranslation: '' } }] };
    assert.throws(() => prepareDailyPublication(db, manifest, incomplete), /完整中文摘要/);
    const [prepared] = prepareDailyPublication(db, manifest, assessment);
    assert.deepEqual(prepared.summary.abstractTranslation, { originalHash: hash(paper.payload.abstract), text: verified.abstractTranslation });
    assert.deepEqual((prepared.summary.background as { authors: string[] }).authors, ['Niansong Zhang']);
    assert.equal(publishDaily(db, manifest, assessment).created, 1);
  } finally { db.close(); }
});

test('career evidence uses the current paper identity and excludes same-day or later works', async () => {
  const author = { id: 'https://openalex.org/A123', display_name: 'Wei Chen', orcid: 'https://orcid.org/0000-0000-0000-000X' };
  const works = [
    { title: 'Existing Compiler', publication_date: '2025-01-01', doi: 'https://doi.org/10.1234/old',
      authorships: [{ author: { id: 'https://openalex.org/A999', display_name: 'Another Author' } }, { author }] },
    { title: 'Later Compiler', publication_date: '2026-11-25', doi: 'https://doi.org/10.1234/new', authorships: [{ author }] },
    { title: 'Namesake Compiler', publication_date: '2025-01-01', doi: 'https://doi.org/10.1234/namesake',
      authorships: [{ author: { ...author, id: 'https://openalex.org/A456' } }] },
  ];
  const result = await paperCareer({ id: '2611.10001', title: 'A New Compiler', authors: ['Wei Chen'], firstDate: '2026-11-24' },
    AbortSignal.timeout(1000), async input => {
      const url = new URL(String(input));
      if (url.hostname === 'pub.orcid.org') return Response.json({
        'researcher-urls': { 'researcher-url': [{ url: { value: 'https://example.org/wei' } }] },
      });
      if (url.pathname.includes('/works/https:')) return Response.json({ authorships: [{ author }] });
      assert.match(url.searchParams.get('filter')!, /A123/);
      return Response.json({ results: works });
    });
  assert.equal(result.gap, undefined);
  assert.equal(result.authors[0].homepage, 'https://example.org/wei');
  assert.deepEqual(result.authors[0].works.map(work => [work.title, work.position]), [['Existing Compiler', 2]]);
});

test('rerun repairs only missing paper fields on the same archived revision', () => {
  const db = openDatabase(':memory:');
  const primary = record('2611.10001', 'A New MLIR Compiler', 'We introduce an MLIR compiler.');
  primary.payload.authors = ['Wei Chen'];
  const issue = '2026-11-24';
  try {
    importDigests(db, { schemaVersion: 1, id: 'repair-test', source: 'daily-collector', entries: [{
      eventId: 'arxiv:2611.10001', eventKind: 'paper', revisionKey: 'v1', topicId: 'compiler/mlir',
      title: '一套新的 MLIR 编译器', reasonToRead: '研究中间表示', targets: [],
      summary: { digest: '保留原日报正文。', problem: '保留研究问题。' },
      primary, references: [], reports: [{ issue, section: 'new' }],
    }] });
    const [row] = listItems(db, 'pending');
    decide(db, { itemId: row.id, action: 'archive', expectedVersion: row.state_version, requestId: 'archive-repair-test' });
    const [job] = pendingPaperRepairs(db, issue).jobs;
    assert(!job.missing.includes('problem'));
    const review = { ...job, sections: { background: '作者曾参与编译器研究。', contributions: '提出一套编译方案。',
      approach: '使用 MLIR 表达计算。', results: '原摘要未报告性能数值。', problem: '无效覆盖' },
      translation: '我们提出一套 MLIR 编译器。', sources: [{ label: '论文原文', url: primary.url }] };
    assert.throws(() => applyPaperRepairs(db, issue, { entries: [{ ...review, originalHash: 'mismatch' }] }), /版本已变化/);
    assert.equal(applyPaperRepairs(db, issue, { entries: [review] }).remaining, 0);
    assert.equal(applyPaperRepairs(db, issue, { entries: [review] }).updated.length, 0);
    assert.equal(listItems(db, 'archived')[0].revision_id, row.revision_id);
    assert.match(String(db.prepare('SELECT data_json FROM entry_edit').get()?.data_json), /保留研究问题/);
  } finally { db.close(); }
});

test('current and historical paper views are narrow while other news and saved archives remain accessible', () => {
  const db = openDatabase(':memory:');
  const make = (id: string, kind: 'paper' | 'release', topicId: string) => ({
    eventId: id, eventKind: kind, revisionKey: '1', topicId, title: id, reasonToRead: 'test', targets: [], summary: { digest: '测试资讯' },
    primary: record(id, id, 'test'), references: [], reports: [{ issue: '2026-11-24', section: 'new' }],
  });
  try {
    const mislabeled = make('misclassified-runtime', 'paper', 'compiler');
    mislabeled.primary.payload = { title: 'Fast Vector Retrieval', abstract: 'We introduce a runtime vector retrieval engine.' };
    importDigests(db, { schemaVersion: 1, id: 'paper-scope-test', source: 'test', entries: [
      make('compiler-paper', 'paper', 'compiler'), make('runtime-paper', 'paper', 'runtime'), make('hardware-news', 'release', 'hardware'),
      mislabeled,
    ] });
    assert.deepEqual(listItems(db, 'current').map(item => item.event_id).sort(), ['compiler-paper', 'hardware-news']);
    const all = listItems(db, 'pending');
    const saved = all.find(item => item.event_id === 'runtime-paper')!;
    decide(db, { itemId: saved.id, action: 'archive', expectedVersion: saved.state_version, requestId: 'archive-outside-current-interests' });
    assert.equal(listItems(db, 'archived')[0].event_id, 'runtime-paper');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM event').get()?.count, 4);
  } finally { db.close(); }
});
