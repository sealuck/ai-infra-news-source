import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { importDigests } from '../src/app/import-digests.js';
import { projectTools, type AssistantEvidence } from '../src/app/project-agent-tools.js';
import { issueWindow } from '../src/core/time.js';
import { openDatabase } from '../src/db/connection.js';

function fixture(t: TestContext, count: number, long = false) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const issue = '2026-12-11';
  const entries = Array.from({ length: count }, (_, i) => ({
    eventId: 'github-release:compiler@' + i, revisionKey: '1', eventKind: 'release', topicId: 'compiler',
    title: '编译器更新 ' + i + (long ? 'A'.repeat(1050) : ''), reasonToRead: '优化图编译', targets: [],
    summary: { digest: '编译器新增图优化 ' + i + (long ? 'B'.repeat(350) : '') },
    reports: [{ issue, section: 'new' }], references: [],
    primary: {
      source: 'github-release', scope: 'compiler', externalId: 'compiler@' + i, revisionKey: '1',
      url: 'https://github.com/example/compiler/releases/tag/v' + i,
      published: { precision: 'instant', utc: issueWindow(issue).from }, submitted: null, payload: {},
    },
  }));
  if (entries.length) importDigests(db, { schemaVersion: 1, id: 'pages', source: 'test', entries });
  const evidence: AssistantEvidence = { local: new Map(), web: new Map() };
  const tools = projectTools(db, undefined, evidence);
  const call = async (input: Record<string, unknown>, name = 'search_entries') => {
    const tool = tools.find(item => item.name === name)!;
    const block = (await tool.execute('test', input)).content[0];
    assert(block.type === 'text');
    assert(block.text.length <= 18000);
    return JSON.parse(block.text);
  };
  return { db, entries, evidence, call };
}

for (const count of [0, 12, 13, 20, 50]) test('assistant reads a complete edition of ' + count + ' entries with stable citations', async t => {
  const { entries, evidence, call } = fixture(t, count);
  let page = await call({ view: 'current' });
  const found: string[] = [];
  do {
    assert.equal(page.total, count);
    assert.equal(page.items.length, Math.min(12, count - found.length));
    for (const item of page.items) {
      found.push(item.id);
      assert.equal(item.ref, 'L' + found.length);
      assert.equal(evidence.local.get(item.url)?.ref, item.ref);
      assert.equal(item.url, '/events/' + encodeURIComponent(item.id));
    }
    assert.equal(page.remaining, count - found.length);
    if (!page.remaining) break;
    assert.equal(typeof page.nextCursor, 'string');
    page = await call({ cursor: page.nextCursor });
  } while (true);
  assert.equal(page.nextCursor, null);
  assert.deepEqual(found, entries.map(e => e.eventId));
  assert.equal(evidence.local.size, count);
  if (count) {
    const last = page.items.at(-1);
    const { entry } = await call({ id: last.id, revisionId: last.revisionId }, 'read_entry');
    assert.equal(entry.ref, last.ref);
    assert.equal(entry.title, last.title);
  }
});

test('assistant cursors retain the original filters and reject stale or unrelated results', async t => {
  const { db, call } = fixture(t, 20);
  const args = { view: 'current', kind: 'other', keyword: '图优化', from: '2026-12-10', through: '2026-12-11' };
  const first = await call(args);
  assert.equal(first.remaining, 8);
  const cursor = first.nextCursor;
  const a = await call({ cursor });
  const b = await call({ ...args, cursor });
  assert.deepEqual(a, b);
  assert.equal(a.items.length, 8);
  assert.equal(a.remaining, 0);
  await assert.rejects(call({ cursor, keyword: '别的词' }), /检索条件/);
  await assert.rejects(call({ cursor: 'bogus' }), /翻页/);
  db.exec('DELETE FROM daily_report_item WHERE rank = 1');
  await assert.rejects(call({ cursor }), /8 条/);
});

test('long results paginate before the tool output limit without dropping rows or allocating extra references', async t => {
  const { call, evidence } = fixture(t, 20, true);
  const seen = new Set();
  let page = await call({ view: 'current' });
  while (true) {
    assert(page.items.length > 0 && page.items.length <= 12);
    for (const item of page.items) {
      assert(!seen.has(item.id));
      seen.add(item.id);
    }
    assert.equal(evidence.local.size, seen.size);
    assert.equal(page.remaining, 20 - seen.size);
    if (!page.nextCursor) break;
    page = await call({ cursor: page.nextCursor });
  }
  assert.equal(seen.size, 20);
});
