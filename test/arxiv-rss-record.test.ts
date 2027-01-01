import assert from 'node:assert/strict';
import { test } from 'node:test';
import { seedDatabase } from '../src/app/config.js';
import { createDailyManifest, prepareDailyPublication, publishDaily, reviewDaily } from '../src/app/daily.js';
import { assessDailyWithLlm, editorialEvidence, llmSettings } from '../src/app/llm-assessment.js';
import { recordSection } from '../src/app/publication.js';
import { rssFirstVersion } from '../src/collectors/arxiv-rss-record.js';
import { paperMetadata, paperReferenceDate } from '../src/core/paper.js';
import { issueWindow } from '../src/core/time.js';
import { openDatabase } from '../src/db/connection.js';

const window = issueWindow('2026-12-11');
const url = 'https://rss.arxiv.org/rss/cs.PL+cs.AR';
const row = { id: '2612.12345v1', announceType: 'new', title: 'MLIR compiler', abstract: 'We present an MLIR compiler.',
  authors: ['First Author', 'Zhe Zhou'], categories: ['cs.PL', 'cs.PL', 'bad code'] };

test('RSS v1 uses the announcement cutoff without claiming a submission or relaxing version checks', () => {
  const paper = rssFirstVersion(row, window.until, url)!;
  assert.equal(paper.url, 'https://arxiv.org/abs/2612.12345v1');
  assert.equal(paper.payload.htmlUrl, 'https://arxiv.org/html/2612.12345v1');
  assert.deepEqual(paper.payload.categories, ['cs.PL']);
  assert.deepEqual(paper.published, { precision: 'instant', utc: window.until });
  assert.equal(paper.submitted, null);
  assert.equal(paper.payload.history, undefined);
  assert.equal(recordSection(paper, window), 'new');
  assert.equal(recordSection(paper, issueWindow('2026-12-12')), 'recent');
  assert.equal(recordSection(paper, issueWindow('2026-12-10')), 'future');
  assert.throws(() => recordSection({ ...paper, revisionKey: 'v2' }, window), /Invalid first/);
  assert.throws(() => recordSection({ ...paper, submitted: paper.published }, window), /Invalid first/);
  assert.throws(() => recordSection({ ...paper, payload: { ...paper.payload, metadataSource: undefined } }, window), /Invalid first/);
  const evidence = editorialEvidence('paper', paper);
  assert.equal(evidence.submitted, null);
  assert.deepEqual(evidence.rssAnnouncement, { type: 'new', announced: window.until, url });
  assert.deepEqual(evidence.authors, row.authors);
  assert.deepEqual(paperReferenceDate({ ...paper.payload, history: [{ version: 'v1', submittedAt: window.from }] }, 'v1'),
    { date: '2026-12-10' });
});

test('incomplete or ambiguous RSS metadata leaves the exact version to the normal lookup', () => {
  for (const patch of [{ id: '2612.12345' }, { id: '2612.12345v2' }, { id: '2612.12345v11' }, { id: '2612.12345v01' },
    { announceType: 'cross' }, { announceType: 'replace' }, { announceType: undefined }, { authors: [] },
    { authors: ['A Name', ' '] }, { authors: ['A Name', 'et al.'] }, { title: '  ' }, { abstract: '' }])
    assert.equal(rssFirstVersion({ ...row, ...patch }, window.until, url), undefined);
  assert.equal(rssFirstVersion(row, 'bad date', url), undefined);
  assert.equal(rssFirstVersion(row, window.until, 'https://rss.arxiv.org.example/rss/cs.PL'), undefined);
});

test('RSS candidates still require the configured contribution review', () => {
  const abstract = 'We present a compilation framework for Vortex.';
  const paper = rssFirstVersion({ ...row, title: 'Tailor: Compiling Triton and PyTorch for a Configurable Open GPU',
    abstract }, window.until, url)!;
  const manifest = createDailyManifest(window, { records: [paper], coverage: [] });
  const [{ alias }] = reviewDaily(manifest, null).paperReviewQueue;
  const assessment = { schemaVersion: 1, manifestHash: manifest.manifestHash, entries: [{ primary: alias, eventKind: 'paper',
    topicId: 'compiler', title: '开放 GPU 编译框架', reasonToRead: '跨平台编译', summary: { digest: '为开放 GPU 提供编译支持。' } }] };
  const db = openDatabase(':memory:');
  try {
    assert.throws(() => prepareDailyPublication(db, manifest, assessment), /尚未逐篇复核/);
    const paperReviews = [{ alias, quote: abstract, reason: '编译框架适配新的 GPU。', verdict: 'direct' }];
    assert.equal(prepareDailyPublication(db, manifest, { ...assessment, paperReviews })[0].reports[0].section, 'new');
  } finally { db.close(); }
});

test('RSS assessment checks author history and versioned award evidence, then publishes with null submitted_json', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedDatabase(db);
  const paper = rssFirstVersion(row, window.until, url)!;
  const manifest = createDailyManifest(window, { records: [paper], coverage: [] });
  const primary = manifest.collection.records[0].alias;
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (source: string | URL) => {
    requests.push(String(source));
    if (String(source) !== paper.payload.htmlUrl) return new Response('', { status: 429 });
    return new Response('<article class="ltx_document">' + row.authors.map(name =>
      '<span class="ltx_creator"><span class="ltx_personname">' + name + '</span>'
      + '<span class="ltx_role_affiliation">Peking University</span>'
      + (name === 'Zhe Zhou' ? '<span class="ltx_role_email">zhouzhe956@pku.edu.cn</span>' : '') + '</span>').join('') + '</article>');
  });
  const entry = { primary, eventKind: 'paper', topicId: 'compiler/mlir', title: 'MLIR 编译器优化', reasonToRead: '研究编译优化',
    summary: { digest: '提出新的 MLIR 编译方案。', abstractTranslation: '我们提出了一个 MLIR 编译器。',
      background: { affiliations: [] }, authorBackground: '论文署名北京大学。', researchLinks: [{ label: '本篇题录', url: paper.url }],
      problem: '编译问题。', approach: '多层中间表示。', contributions: ['新编译方案。'],
      results: [{ result: '摘要未报告实测结果。', conditions: '实验条件待核实。' }] } };
  const options = llmSettings({ AI_NEWS_LLM_MODEL: 'fixture', AI_NEWS_LLM_BASE_URL: 'http://127.0.0.1:1' });
  const { assessment } = await assessDailyWithLlm(db, manifest, options, async (_, init) => {
    const data = JSON.parse(JSON.parse(String(init?.body)).messages[1].content);
    const draft = data.papers ? {
      paperReviews: data.papers.map(({ alias }: { alias: string }) => ({
        alias, choice: 'compiler/mlir', quoteIndex: 0, reason: '直接改进 MLIR 编译器。',
      })),
    } : { entries: [entry] };
    return Response.json({ choices: [{ message: { content: JSON.stringify(draft) } }] });
  });
  assert.deepEqual(assessment.paperReviews.map(r => [r.alias, r.verdict, r.topicId]), [[primary, 'direct', 'compiler/mlir']]);
  assert.ok(requests.some(request => request.startsWith('https://api.openalex.org/works/')));
  assert.ok(requests.includes('https://arxiv.org/html/' + row.id));
  assert.deepEqual(assessment.entries[0].summary.authorAwards?.map(award => award.name), ['Zhe Zhou']);
  assert.equal(publishDaily(db, manifest, assessment).created, 1);
  assert.equal(db.prepare("SELECT submitted_json FROM source_record WHERE source='arxiv'").get()?.submitted_json, null);
  const revision = db.prepare("SELECT id FROM event_revision WHERE event_id='arxiv:2612.12345'").get()!;
  const metadata = paperMetadata(db, 'arxiv:2612.12345', String(revision.id))!;
  assert.equal(metadata.date, window.issue);
  assert.equal(metadata.dateBasis, 'announcement');
});
