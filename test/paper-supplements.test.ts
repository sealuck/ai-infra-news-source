import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { openDatabase } from '../src/db/connection.js';
import { importDigests } from '../src/app/import-digests.js';
import { getReport, listHistoryPage, listItems } from '../src/app/queries.js';
import { paperVerificationStatus, startPaperReadingWorker } from '../src/app/paper-reading.js';

const now = Date.parse('2026-12-17T11:50:00Z');
const old = '2026-12-04';
const today = '2026-12-17';

function batch(id: string, issue: string, start: number, count: number, indexed = true) {
  const utc = '2026-12-03T12:00:00.000Z';
  const name = 'Jane Compiler';
  const authorEvidence = { date: '2026-12-03', notes: [], identities: [
    { name, authorId: 'https://openalex.org/A54321', paper: 'https://openalex.org/W98765' },
  ] };
  return { schemaVersion: 1, id, source: 'test', entries: Array.from({ length: count }, (_, i) => {
    const externalId = '2612.' + (10000 + start + i);
    const title = 'MLIR Compiler ' + externalId;
    return { eventId: 'arxiv:' + externalId, eventKind: 'paper', revisionKey: 'v1', topicId: 'compiler/mlir',
      title, reasonToRead: title, targets: [], references: [], reports: [{ issue, section: 'recent' }],
      summary: { digest: title, ...(indexed && { authorEvidence }) },
      primary: { source: 'arxiv', scope: externalId, externalId, revisionKey: 'v1', url: 'https://arxiv.org/abs/' + externalId + 'v1',
        published: { precision: 'instant', utc }, submitted: null, payload: { title,
          abstract: 'We present an MLIR compiler.', authors: [name], history: [{ version: 'v1', submittedAt: utc }] } } };
  }) };
}

test('personal feeds put supplemented papers first across pages without changing issue membership or public order', t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  importDigests(db, batch('old', old, 0, 1));
  importDigests(db, batch('previous', '2026-12-16', 1, 1));
  importDigests(db, batch('today', today, 2, 2));
  const oldAdditions = batch('older-papers', old, 4, 29);
  importDigests(db, oldAdditions);
  const newAdditions = batch('latest-papers', today, 33, 2);
  importDigests(db, newAdditions);
  const ids = (items: { event_id: string }[]) => items.map(i => i.event_id);
  const current = listItems(db, 'current');
  assert.deepEqual(ids(current.slice(0, 2)), newAdditions.entries.map(e => e.eventId));
  assert.deepEqual(ids(listItems(db, 'current', { publicEditions: true })), ids(getReport(db, today).items));
  const options = { from: old, through: today };
  const page = listHistoryPage(db, options);
  const rest = listHistoryPage(db, options, page.next!);
  const rows = [...page.rows, ...rest.rows];
  assert.equal(rows.length, 31);
  assert.deepEqual(ids(rows), ids(listItems(db, 'history', options)));
  assert.deepEqual(ids(rows.slice(0, 29)), oldAdditions.entries.map(e => e.eventId));
  assert(rows.slice(0, 29).every(x => x.included_on === old && x.supplemented_on === today));
  assert.equal(listHistoryPage(db, { ...options, from: '2026-12-16' }).total, 1);
  const published = listHistoryPage(db, { ...options, publicEditions: true });
  assert.equal(published.rows[0].included_on, '2026-12-16');
  assert(!published.rows.some(x => x.supplemented_on));
  t.mock.timers.tick(86_400_000);
  assert.equal(importDigests(db, oldAdditions).linked, 0);
  importDigests(db, batch('next', '2026-12-18', 35, 1));
  importDigests(db, batch('following', '2026-12-19', 36, 1));
  const later = listHistoryPage(db, { ...options, through: '2026-12-19' });
  assert.equal(later.rows[0].included_on, '2026-12-18');
  assert.equal(later.rows[1].supplemented_on, today);
});

test('the background worker drains successive batches of three immediately and polls only when idle', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  importDigests(db, batch('queue', old, 0, 8));
  let running = 0, peak = 0, calls = 0, pdf = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (new URL(url).pathname.startsWith('/pdf/')) pdf++;
    else calls++;
    peak = Math.max(peak, ++running);
    await Promise.resolve();
    running--;
    return new Response(null, { status: 404 });
  });
  const stop = startPaperReadingWorker(db);
  await setImmediate();
  assert.equal(peak, 3);
  assert.equal(calls, 8);
  assert.equal(pdf, 8);
  assert.equal(Date.now(), now);
  importDigests(db, batch('more', today, 10, 1));
  t.mock.timers.tick(29_999);
  await setImmediate();
  assert.equal(calls, 8);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(calls, 9);
  assert.equal(pdf, 9);
  await stop();
  importDigests(db, batch('later', today, 20, 1));
  t.mock.timers.tick(30_000);
  await setImmediate();
  assert.equal(calls, 9);
});

for (const source of ['arxiv.org', 'api.openalex.org']) {
  test('the worker respects Retry-After from ' + source + ' and reuses successful work', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
    const db = openDatabase(':memory:');
    t.after(() => db.close());
    importDigests(db, batch('limit', old, 0, 5, source === 'arxiv.org'));
    let html = 0, pdf = 0, limited = false;
    t.mock.method(globalThis, 'fetch', async (url: URL | string) => {
      const host = new URL(url).hostname;
      if (new URL(url).pathname.startsWith('/html/')) html++;
      if (new URL(url).pathname.startsWith('/pdf/')) pdf++;
      if (!limited && host === source) {
        limited = true;
        return new Response(null, { status: 429, headers: { 'Retry-After': '45' } });
      }
      return new Response(null, { status: 404 });
    });
    const stop = startPaperReadingWorker(db);
    await setImmediate();
    assert.equal(html, 3);
    assert.equal(pdf, source === 'arxiv.org' ? 2 : 3);
    t.mock.timers.tick(44_999);
    await setImmediate();
    assert.equal(html, 3);
    t.mock.timers.tick(1);
    await setImmediate();
    assert.equal(html, source === 'arxiv.org' ? 6 : 5);
    assert.equal(pdf, 5);
    assert(paperVerificationStatus(db).every(x => x.verification.authors === 'verified'));
    await stop();
  });
}
