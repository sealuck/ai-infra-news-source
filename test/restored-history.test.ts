import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { seedDatabase } from '../src/app/config.js';
import { changeLabel } from '../src/app/entries.js';
import { commitManualArchive, type ManualPreview } from '../src/app/manual-archive.js';
import type { SourceRecord } from '../src/app/publication.js';
import { getEvent, getReport, listHistoryPage, listItems, searchCandidates } from '../src/app/queries.js';
import { replay } from '../src/app/replay.js';
import { decide } from '../src/app/review.js';
import { loadFixture } from '../src/collectors/replay.js';
import { openDatabase } from '../src/db/connection.js';
import { createReviewServer } from '../src/web/server.js';

const fixture = loadFixture();
const first = '2026-11-23';
const second = '2026-11-24';

function manual(db: DatabaseSync, paper: boolean, topicId = 'compiler') {
  const url = paper ? 'https://arxiv.org/abs/2301.10001v1' : 'https://example.org/research';
  const primary: SourceRecord = {
    source: paper ? 'arxiv' : 'web', scope: paper ? 'cs.AI' : 'example.org',
    externalId: paper ? '2301.10001' : url, revisionKey: paper ? 'v1' : 'original',
    url, submitted: null, published: paper ? { precision: 'date', calendarDate: '2023-01-05' } : { precision: 'unknown' },
    payload: paper ? { title: 'Animal Behaviour', authors: ['Example Author'], abstract: 'Observations of bird migration.' } : {},
  };
  const draft: ManualPreview['draft'] = {
    kind: paper ? 'paper' : 'technical_update', title: paper ? '候鸟观察记录' : '未注明日期的项目更新',
    digest: '手工收录的历史资料。', topicId, authors: paper ? 'Example Author' : '', reasonToRead: '',
    affiliations: '', authorBackground: '', problem: '', contributions: '', approach: '', results: '', abstractTranslation: '',
  };
  const preview: ManualPreview = {
    primary, sources: [primary], matches: [], draft, abstract: String(primary.payload.abstract ?? ''),
    warnings: [], research: [], links: url, material: '', choice: draft.kind,
  };
  const id = commitManualArchive(db, preview, new URLSearchParams({ ...draft, allowGaps: '1' }));
  const item = listItems(db, 'archived').find(row => row.id === id)!;
  const included = String(db.prepare('SELECT archive_date FROM archive_entry WHERE review_item_id = ?').get(id)!.archive_date);
  return { ...item, included, url };
}

test('restoring undated manual archives keeps them in local history, never in the latest or public edition', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const report = replay(db, fixture, first);
  const current = listItems(db, 'current');
  const item = manual(db, false);
  changeLabel(db, { eventId: item.event_id, action: 'add', label: '资料' });
  const request = { itemId: item.id, expectedVersion: 1, action: 'restore', requestId: 'restore' } as const;
  const result = decide(db, request);
  assert.deepEqual(decide(db, request), result);
  assert.throws(() => decide(db, { ...request, requestId: 'stale' }), /Stale review version/);
  assert.deepEqual(getReport(db, first), report);
  assert.deepEqual(listItems(db, 'current'), current);
  const filters = { keyword: item.title, labels: ['资料'], from: item.included, through: item.included };
  const page = listHistoryPage(db, filters);
  assert.equal(page.total, 1);
  assert.equal(page.rows[0].id, item.id);
  assert.equal(page.rows[0].included_on, item.included);
  assert.equal(page.rows[0].report_section, null);
  assert.deepEqual(getEvent(db, item.event_id).evidence.map(source => source.url), [item.url]);
  assert.equal(listItems(db, 'archived').length, 0);
  assert.deepEqual(listItems(db, 'history', { ...filters, labels: ['不存在'] }), []);
  assert.deepEqual(listItems(db, 'current', { keyword: item.title, publicEditions: true }), []);
  assert.equal(listHistoryPage(db, { keyword: item.title, publicEditions: true }).total, 0);
});

test('restored manual papers stay searchable outside current interests, retaining the original date and explicit filters', t => {
  for (const topicId of ['compiler', 'infra']) {
    const db = openDatabase(':memory:');
    t.after(() => db.close());
    seedDatabase(db);
    const item = manual(db, true, topicId);
    // Earlier manual workflows did not use the current request ID convention.
    db.prepare("UPDATE review_decision SET request_id = 'user-requested' WHERE review_item_id = ?").run(item.id);
    decide(db, { itemId: item.id, expectedVersion: 1, action: 'restore', requestId: 'restore' });
    const filters = { keyword: item.title, onlyPapers: true, topic: topicId };
    assert.deepEqual(listItems(db, 'current'), []);
    const history = listItems(db, 'history', filters);
    assert.equal(history.length, 1);
    assert.equal(history[0].date, '2023-01-05');
    assert.equal(history[0].included_on, item.included);
    assert.deepEqual(searchCandidates(db, 'history', filters).map(match => match.id), [item.event_id]);
    assert.deepEqual(listItems(db, 'history', { ...filters, topic: 'runtime' }), []);
    assert.deepEqual(listItems(db, 'history', { ...filters, onlyPapers: false, onlyOther: true }), []);
    decide(db, { itemId: item.id, expectedVersion: 2, action: 'archive', requestId: 'again' }, '2030-01-01T00:00:00Z');
    decide(db, { itemId: item.id, expectedVersion: 3, action: 'restore', requestId: 'again-restore' }, '2030-01-02T00:00:00Z');
    assert.deepEqual(listItems(db, 'history', filters).map(row => row.included_on), [item.included]);
  }
});

test('restoring a daily article returns it to its original edition, even if the request came from a manual workflow', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  replay(db, fixture, first);
  const item = listItems(db, 'current')[0];
  const restore = (version: number) => decide(db, {
    itemId: item.id, action: 'restore', expectedVersion: version, requestId: 'restore-' + version,
  });
  decide(db, { itemId: item.id, action: 'archive', expectedVersion: 0, requestId: 'manual:archive' });
  restore(1);
  assert.equal(listItems(db, 'current').filter(row => row.id === item.id).length, 1);
  decide(db, { itemId: item.id, action: 'archive', expectedVersion: 2, requestId: 'manual:archive-again' });
  replay(db, fixture, second);
  restore(3);
  assert.deepEqual(listItems(db, 'current'), []);
  const history = listItems(db, 'history', { from: first, through: second }).filter(row => row.id === item.id);
  assert.deepEqual(history.map(row => row.included_on), [first]);
  assert.equal(history[0].report_section, item.report_section);
  assert.equal(getReport(db, first).items.filter(row => row.item_id === item.id).length, 1);
  assert.deepEqual(getReport(db, second).items, []);
});

test('restoration links target the exact version in history or the current edition, even beyond the history window', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  replay(db, fixture, first);
  const article = listItems(db, 'current').find(row => row.event_id === 'wllama-4')!;
  decide(db, { itemId: article.id, action: 'archive', expectedVersion: 0, requestId: 'first' });
  const undated = manual(db, false);
  const paper = manual(db, true);
  await withReader(db, false, async (get, origin) => {
    const submit = async (ids: string[], version: number) => {
      const items = ids.map(itemId => ({ itemId, expectedVersion: version, action: 'restore', requestId: 'restore-' + version }));
      const reply = await fetch(origin + '/api/review/decisions', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items }) });
      assert.equal(reply.status, 200);
      return (await reply.json()).items;
    };
    const [current, old, restoredPaper, rejected] = await submit([article.id, undated.id, paper.id, 'missing'], 1);
    assert.equal(current.restoredUrl, '/inbox#review-' + article.id);
    assert(!rejected.ok && !rejected.restoredUrl);
    for (const row of [old, restoredPaper]) {
      assert.equal(row.restoredUrl, '/history?entry=' + row.itemId + '#review-' + row.itemId);
      const html = await get(row.restoredUrl);
      assert(html.includes('id="review-' + row.itemId + '"'));
      assert.equal(html.match(/data-review-row>/g)?.length, 1);
      assert(html.includes('查看全部历史资讯'));
    }
    const redirected = await fetch(origin + '/events/' + encodeURIComponent(undated.event_id), { redirect: 'manual' });
    assert.equal(redirected.headers.get('location'), old.restoredUrl);
    decide(db, { itemId: article.id, action: 'archive', expectedVersion: 2, requestId: 'once-more' });
    replay(db, fixture, second);
    const [historical] = await submit([article.id], 3);
    assert.equal(historical.restoredUrl, '/history?entry=' + article.id + '#review-' + article.id);
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2030-01-01T00:00:00Z') });
    assert(!(await get('/history')).includes('id="review-' + article.id + '"'));
    const target = await get(historical.restoredUrl);
    assert(target.includes('id="review-' + article.id + '"'));
    const script = await get('/app.js');
    assert.match(script, /查看已恢复条目/);
    assert.doesNotThrow(() => new Function(script));
  });
});

async function withReader(db: DatabaseSync, readOnly: boolean, run: (get: (path: string) => Promise<string>, origin: string) => Promise<void>) {
  const server = createReviewServer(db, 0, { readOnly, enrichWatchAuthors: false });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address === 'object');
  const origin = 'http://127.0.0.1:' + address.port;
  try {
    await run(async path => {
      const response = await fetch(origin + path);
      assert.equal(response.status, 200);
      return response.text();
    }, origin);
  } finally {
    server.close();
    await once(server, 'close');
  }
}

test('local and public inboxes start with results and keep the edition date only in the local assistant', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  replay(db, fixture, first);
  const paper = listItems(db, 'current', { onlyPapers: true })[0];
  decide(db, { itemId: paper.id, action: 'archive', expectedVersion: 0, requestId: 'archive-paper' });
  for (const readOnly of [false, true]) await withReader(db, readOnly, async get => {
    for (const [query, visible] of [['', readOnly ? 4 : 3], ['?kind=paper', readOnly ? 1 : 0], ['?keyword=unmatched-test', 0]]) {
      const html = await get('/inbox' + query);
      const main = html.split('<main>')[1].split('</main>')[0];
      assert.doesNotMatch(main, /class="list-summary"|最新一期|本期 \d+ 条|当前显示|data-current-visible/);
      assert.match(main, /<div class="listing-column"><(?:form id="review-list"|div class="feed-list"|p class="card")/);
      assert.equal(html.includes('最新一期 <time datetime="' + first + '">'), !readOnly);
      assert.equal(html.match(/<article /g)?.length ?? 0, visible);
    }
  });
  replay(db, fixture, second);
  await withReader(db, false, async get => {
    const empty = await get('/inbox');
    assert.doesNotMatch(empty, /class="list-summary"|本期 0 条/);
    assert.match(empty, /<div class="listing-column"><p class="card">/);
  });
});

test('history keeps its original papers when opened from an old current-interest link', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const historical = structuredClone(fixture);
  for (const record of historical.issues[first].decisions) {
    if (record.kind !== 'add_evidence' && record.eventKind === 'paper') record.topicId = 'infra';
  }
  const item = replay(db, historical, first).items.find(row => row.event_id === 'tenon')!;
  const selector = 'id="review-' + item.item_id + '"';
  replay(db, historical, second);
  const path = '/history?kind=paper&from=' + first + '&through=' + second;
  const oldQuery = '&currentInterestsOnly=1';
  for (const readOnly of [false, true]) await withReader(db, readOnly, async get => {
    const html = await get(path + oldQuery);
    assert(html.includes(selector));
    assert.doesNotMatch(html, /只看当前兴趣|已按当前兴趣隐藏|currentInterestsOnly|class="list-summary"|data-history-total|共 \d+ 条/);
    assert.equal(html, await get(path));
    const pagePath = path.replace('/history?', '/api/history/page?');
    const page = JSON.parse(await get(pagePath + oldQuery));
    assert.equal(page.total, 1);
    assert(page.html.includes(selector));
    assert.deepEqual(page, JSON.parse(await get(pagePath)));
    if (!readOnly) {
      assert.equal(await get('/api' + path + oldQuery), await get('/api' + path));
    }
  });
});

test('a revision in consecutive reports uses each report’s own section and links to the latest edition', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const entry = replay(db, fixture, first).items.find(row => row.event_id === 'wllama-4')!;
  const issue = replay(db, fixture, second);
  db.prepare(`INSERT INTO daily_report_item (report_id, event_id, revision_id, rank, section)
    SELECT id, ?, ?, 1, 'recent' FROM daily_report WHERE run_id = ?`).run(entry.event_id, entry.revision_id, issue.runId);
  for (const readOnly of [false, true]) await withReader(db, readOnly, async (get, origin) => {
    const current = await get('/inbox');
    assert.doesNotMatch(current, /class="list-summary"|本期 1 条|近期补充 1 条/);
    assert(current.includes('id="review-' + entry.item_id + '"') && current.includes('<span>近期补充</span>'));
    const history = await get('/history?from=' + first + '&through=' + first);
    const older = history.split('id="review-' + entry.item_id + '"')[1]?.split('</article>')[0];
    assert(older?.includes('<span>本期新增</span>'));
    const link = await fetch(origin + '/events/' + entry.event_id, { redirect: 'manual' });
    assert.equal(link.headers.get('location'), '/inbox#review-' + entry.item_id);
  });
});
