import assert from 'node:assert/strict';
import { test } from 'node:test';
import { seedDatabase } from '../src/app/config.js';
import { createDailyManifest, prepareDailyPublication, publishDaily } from '../src/app/daily.js';
import { assessDailyWithLlm, llmSettings } from '../src/app/llm-assessment.js';
import { createPaperEvidenceValidator } from '../src/app/paper-evidence.js';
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
