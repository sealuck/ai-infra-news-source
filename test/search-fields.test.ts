import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { entrySearchIndex, entrySearchText } from '../src/app/entry-search.js';
import { changeLabel, saveEntry } from '../src/app/entries.js';
import { importDigests } from '../src/app/import-digests.js';
import { saveAbstractTranslation } from '../src/app/paper-reading.js';
import { publicSnapshot } from '../src/app/public-snapshot.js';
import { listHistoryPage, listItems, searchCandidates } from '../src/app/queries.js';
import { decide } from '../src/app/review.js';
import { hash } from '../src/core/json.js';
import { searchScore } from '../src/core/search.js';
import { issueWindow } from '../src/core/time.js';
import { openDatabase } from '../src/db/connection.js';
import { createReviewServer } from '../src/web/server.js';

const from = '2026-12-09';
const through = '2026-12-10';
const range = { from, through };
const paper = '2612.12345';
const eventId = 'arxiv:' + paper;
const label = 'UniqueResearchTag';

test('the static search scorer honors arXiv IDs even when the text cites another paper', () => {
  const title = '另一篇 arXiv 论文 2612.12346';
  const text = '参考 2612.12345v1';
  for (const query of [eventId, 'arXiv: 2612.12345V2', 'https://arxiv.org/html/2612.12345v2#S1']) {
    assert.ok(searchScore(query, title, text, eventId, 'v2') >= 0);
  }
  for (const query of ['2612.12346', '2612.12345v1', '2612.1234']) {
    assert.equal(searchScore(query, title, text, eventId, 'v2'), -1);
  }
});

test('search text includes editorial prose, supplied credits and labels only', () => {
  const source = {
    background: { notes: '团队简介', verified: [{ works: [{ title: 'PriorWork', role: '第一作者', references: ['hidden'] }] }] },
    results: [{ result: '编译速度', conditions: '测试条件', references: ['hidden'] }],
    reviewDepth: 'internal', diagnostics: { digest: 'hidden' }, digest: '摘要正文',
    researchLinks: [{ url: 'https://example.org/hidden' }],
  };
  const text = entrySearchText(JSON.stringify(source), ['甲作者', '乙公司'], [label]);
  for (const term of ['团队简介', 'PriorWork', '第一作者', '编译速度', '测试条件', '摘要正文', '甲作者', '乙公司', label]) {
    assert.ok(text.includes(term), term);
  }
  assert.doesNotMatch(text, /hidden|internal|digest|reviewDepth|references|example\.org/);
  assert.equal(text, entrySearchText(source, ['甲作者', '乙公司'], [label]));
});

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'search-fields-'));
  const path = join(dir, 'news.sqlite');
  const db = openDatabase(path);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const entry = (issue: string, revisionKey: string, digest: string) => {
    const original = 'We propose an MLIR compiler with a QuantumStencil optimization.';
    return {
      eventId, revisionKey, eventKind: 'paper', topicId: 'compiler/mlir', title: 'AscendLLM 用编译器生成算子',
      reasonToRead: '编译优化', reports: [{ issue, section: 'new' }], references: [], targets: [],
      primary: {
        source: 'arxiv', scope: 'cs.PL', externalId: paper, revisionKey, url: 'https://arxiv.org/abs/' + paper + revisionKey,
        published: { precision: 'instant', utc: issueWindow(issue).from }, submitted: null,
        payload: { title: 'MLIR compiler', abstract: original, authors: ['Fern Oswald'], privateHint: 'OpaqueMetadata' },
      },
      summary: {
        digest, reviewDepth: 'brief', background: { authors: ['Fern Oswald'], affiliations: ['Example Institute'] },
        contributions: ['LayerProjection 变换'], results: [{ result: '性能改善', conditions: 'IronChip 平台' }],
        abstractTranslation: { text: '摘要译文使用向量分解。', originalHash: hash(original) },
        researchLinks: [{ label: '相关工作', url: 'https://arxiv.org/abs/2612.98765v4' }],
        authorEvidence: { privateNote: 'InternalEvidenceOnly' },
      },
    };
  };
  importDigests(db, { schemaVersion: 1, source: 'test', id: 'search-fields', entries: [
    entry(from, 'v1', '旧版采用 RainwaterPass。'), entry(through, 'v2', '增加 digest 指令。'),
  ] });
  changeLabel(db, { eventId, action: 'add', label });
  return { db, path };
}

test('local and assistant keyword search matches visible values, not internal keys, hashes or source URLs', t => {
  const { db } = fixture(t);
  for (const keyword of ['digest', 'reviewDepth', 'brief', 'originalHash', 'OpaqueMetadata', 'InternalEvidenceOnly', 'arxiv.org']) {
    assert.equal(listItems(db, 'history', { ...range, keyword }).length, 0, keyword);
    assert.equal(searchCandidates(db, 'history', { keyword }).length, 0, keyword);
  }
  for (const keyword of ['digest', 'AscendLLM用编译器生成算子', 'Fern Oswald', 'Example Institute', 'LayerProjection', 'IronChip', label]) {
    assert.equal(listItems(db, 'current', { keyword }).length, 1, keyword);
    assert.equal(searchCandidates(db, 'current', { keyword }).length, 1, keyword);
  }
});

test('arXiv identifiers select the exact article and optional version, excluding references to other papers', t => {
  const { db } = fixture(t);
  for (const keyword of [paper, eventId, paper + 'v2', 'https://arxiv.org/pdf/' + paper + 'v2.pdf']) {
    assert.equal(listItems(db, 'current', { keyword }).length, 1, keyword);
  }
  for (const keyword of [paper + 'v1', '2612.98765', '2612.98765v4', '2612.1234']) {
    assert.equal(listItems(db, 'current', { keyword }).length, 0, keyword);
  }
  assert.equal(listHistoryPage(db, { ...range, keyword: eventId + 'v1' }).total, 1);
  assert.equal(listHistoryPage(db, { ...range, keyword: eventId + 'v2' }).total, 0);
});

test('search uses the live archived edit, without exposing its source query, archive note or stale digest', t => {
  const { db } = fixture(t);
  const [row] = listItems(db, 'history', range);
  decide(db, { itemId: row.id, action: 'archive', requestId: 'archive-search', expectedVersion: row.state_version,
    note: 'PrivateArchiveMemo' });
  saveEntry(db, { eventId, revisionId: row.revision_id, version: 0, draft: {
    title: 'LLVM实现快速编译', topicId: row.topic_id, reasonToRead: '高效编译',
    sections: { digest: '使用 LunarCompiler。', contributions: '更新 LoweringStage。' },
    entities: { author: ['Display Name'], organization: ['Display Company'] },
    sources: [{ label: '原文', url: 'https://example.org/?PrivateSearchMarker' }],
  } }, 'user');
  for (const keyword of ['LLVM 实现快速编译', 'LunarCompiler', 'LoweringStage', 'Display Name', 'Display Company', label]) {
    assert.equal(listItems(db, 'archived', { keyword }).length, 1, keyword);
  }
  for (const keyword of ['sections', 'digest', 'RainwaterPass', 'PrivateArchiveMemo', 'PrivateSearchMarker']) {
    assert.equal(listItems(db, 'archived', { keyword }).length, 0, keyword);
  }
});

test('a legacy entry finds the displayed imported digest for its own revision only', t => {
  const { db } = fixture(t);
  const keyword = 'RainwaterPass';
  db.prepare("UPDATE event_revision SET summary_json = json_remove(summary_json, '$.digest') WHERE event_id = ?").run(eventId);
  assert.equal(listHistoryPage(db, { ...range, keyword }).total, 1);
  assert.equal(listItems(db, 'current', { keyword }).length, 0);
  assert.equal(listItems(db, 'current', { keyword: 'digest' }).length, 1);
  assert.equal(listHistoryPage(db, { ...range, keyword: 'InternalEvidenceOnly' }).total, 0);
});

test('local, read-only and public history use matching text and only include labels when visible', t => {
  const { db, path } = fixture(t);
  const readOnly = new DatabaseSync(path, { readOnly: true });
  const snapshot = publicSnapshot(path, from, through, { includeLabels: true });
  const hidden = publicSnapshot(path, from, through, { includeLabels: false });
  try {
    for (const source of [db, readOnly, snapshot, hidden]) {
      const options = { ...range, publicEditions: source === snapshot || source === hidden, includeLabels: source !== hidden };
      const count = (keyword: string) => listHistoryPage(source, { ...options, keyword }).total;
      assert.equal(count('AscendLLM用编译器生成算子'), 1);
      assert.equal(count('IronChip'), 1);
      assert.equal(count(label), source === hidden ? 0 : 1);
      assert.equal(count('reviewDepth'), 0);
      assert.equal(count(eventId + 'v1'), 1);
      assert.equal(count(paper + 'v2'), 0);
    }
    assert.equal(listHistoryPage(snapshot, { ...range, publicEditions: true, keyword: label }).total, 0);
    for (const candidate of [label, 'NotARealLabel']) {
      assert.equal(listHistoryPage(snapshot, { ...range, publicEditions: true, labels: [candidate] }).total, 1);
    }
  } finally { readOnly.close(); snapshot.close(); hidden.close(); }
});

test('explicitly hidden labels cannot be listed or inferred from archive filters or event details', async t => {
  const { db, path } = fixture(t);
  const [row] = listItems(db, 'history', range);
  decide(db, { itemId: row.id, action: 'archive', requestId: 'archive-label', expectedVersion: row.state_version });
  const snapshot = publicSnapshot(path, from, through, { includeLabels: true });
  const server = createReviewServer(snapshot, 0, { readOnly: true, publicLabels: false }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const options = { includeLabels: false };
    assert.deepEqual(listItems(snapshot, 'archived')[0].labels, [label]);
    assert.deepEqual(listItems(snapshot, 'archived', options)[0].labels, []);
    assert.equal(listItems(snapshot, 'archived', { ...options, keyword: label }).length, 0);
    assert.equal(listItems(snapshot, 'archived', { ...options, labels: ['NotARealLabel'] }).length, 1);
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    for (const route of ['/archive', '/history', '/inbox', '/events/' + encodeURIComponent(eventId)]) {
      const page = await fetch(origin + route + '?label=' + label);
      assert.equal(page.status, 200);
      const html = await page.text();
      assert(!html.includes(label), route);
      assert(!html.includes('data-filter-labels'), route);
    }
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    snapshot.close();
  }
});

test('paper searches use the original abstract and current translated abstract, not a superseded translation', t => {
  const { db, path } = fixture(t);
  const [paper] = listItems(db, 'history', range);
  const before = entrySearchIndex(db);
  assert.equal(before, entrySearchIndex(db));
  assert.match(before.get(paper.revision_id)!.text, /向量分解/);
  saveAbstractTranslation(db, eventId, 'v1', '最新译文使用循环流水化。');
  assert.notEqual(before, entrySearchIndex(db));
  const snapshot = publicSnapshot(path, from, through);
  try {
    for (const source of [db, snapshot]) {
      const count = (keyword: string) => listHistoryPage(source, { ...range, publicEditions: source === snapshot, keyword }).total;
      assert.equal(count('QuantumStencil'), 1);
      assert.equal(count('循环流水化'), 1);
      assert.equal(count('向量分解'), 0);
    }
  } finally { snapshot.close(); }
});
