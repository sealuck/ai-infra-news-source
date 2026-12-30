import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { retryDue } from '../src/app/collection-retry.js';
import { logRetry } from '../src/app/collection-retry-log.js';
import { SourceHttpError } from '../src/collectors/arxiv.js';
import { issueWindow } from '../src/core/time.js';
import { openDatabase } from '../src/db/connection.js';

const window = issueWindow('2026-12-18');
const feed = { name: 'Private Author', url: 'https://blog.example.org/secret-path?key=secret-query' };
const sources = () => ({ feeds: [feed], accounts: [], repositories: [], mirrors: [], categories: [], paperAuthors: [] });
const body = '<rss><item><title>Private Title</title><pubDate>' + window.from
  + '</pubDate><link>https://blog.example.org/article</link><description>Private Body</description></item>'
  + '<item><pubDate>2025-01-01T00:00:00Z</pubDate></item></rss>';
function queue(db: ReturnType<typeof openDatabase>, checkpoint = deflateSync(JSON.stringify({ pages: {} }))) {
  db.prepare('INSERT INTO collection_retry(issue,source,scope,due,checkpoint) VALUES (?,?,?,?,?)')
    .run(window.issue, 'official-feed', feed.name, 0, checkpoint);
}

test('retry history survives queue recovery and excludes credentials, labels, response text and article content', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(window.until) + 2 * 86_400_000 });
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  queue(db);
  const start = new Date().toISOString();
  await retryDue(db, sources, async url => {
    t.mock.timers.tick(37);
    throw new SourceHttpError(429, url, '60', 'private upstream response');
  });
  assert.equal(db.prepare('SELECT count(*) n FROM collection_retry').get()?.n, 1);
  t.mock.timers.tick(120_000);
  const notified: string[] = [];
  await retryDue(db, sources, async () => body, undefined, issue => notified.push(issue));
  const rows = db.prepare('SELECT * FROM collection_retry_log ORDER BY id').all();
  assert.deepEqual(rows.map(row => [row.issue, row.outcome, row.pending, row.records, row.added]),
    [[window.issue, 'failed', 1, 0, 0], [window.issue, 'recovered', 0, 1, 1]]);
  assert.equal(rows[0].started_at_utc, start);
  assert.equal(rows[0].elapsed_ms, 37);
  assert.deepEqual(JSON.parse(String(rows[0].details_json)).failures,
    [{ source: 'official-feed', reason: 'HTTP 429', endpoint: 'blog.example.org', count: 1 }]);
  assert.doesNotMatch(JSON.stringify(rows), /private|secret|key=/i);
  assert.deepEqual(notified, [window.issue]);
  assert.equal(db.prepare('SELECT count(*) n FROM collection_retry').get()?.n, 0);
});

test('each search group keeps its own page, stall count and fallback status without recording names or URLs', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const job = { issue: window.issue, source: 'papers', scope: 'discovery' };
  const group = 'Private Author';
  const cursor = 'https://private:password@export.arxiv.org/api/query?search_query=private&api_key=secret#fragment';
  const state = { pending: [{ ...job, due: Date.now() + 60000, pages: {} }], paperSearchPages: { [group]: 2 } };
  for (const page of [2, 3]) {
    state.paperSearchPages[group] = page;
    logRetry(db, job, { started: Date.now(), before: { [group]: 2 }, state, added: 0, batch: { records: [], coverage: [
      { source: 'paper-authors', scope: group, cursor, error: 'Search page budget reached', status: 'partial', note: 'Private notes',
        progress: { group, page, stalled: page === 2 ? 2 : 0, fallback: page === 3, switched: page === 3, done: false } },
      { source: 'paper-topics', scope: 'secret topic', status: 'complete', cursor: null, error: null,
        progress: { group: 'another', page: 0, stalled: 0, fallback: false, done: true } },
    ] } });
  }
  const rows = db.prepare('SELECT * FROM collection_retry_log ORDER BY id').all();
  assert.deepEqual(rows.map(row => [row.outcome, row.fallback]), [['no_progress', 0], ['progress', 1]]);
  const first = JSON.parse(String(rows[0].details_json));
  const last = JSON.parse(String(rows[1].details_json));
  assert.equal(first.groups.length, 2);
  assert.equal(first.groups[0].stalled, 2);
  assert.equal(last.groups[0].group, first.groups[0].group);
  assert.equal(last.groups[0].before, 2);
  assert.equal(last.groups[0].next, 3);
  assert.equal(last.groups[0].fallback, true);
  assert.equal(last.groups[0].switched, true);
  assert.equal(last.groups[0].endpoint, 'export.arxiv.org/api/query');
  assert.equal(last.failures[0].endpoint, 'export.arxiv.org/api/query');
  assert.doesNotMatch(JSON.stringify(rows), /private|password|secret|fragment|api_key|search_query/i);
});

test('checkpoint exceptions leave the retry scheduled and broken diagnostics cannot prevent a successful retry', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  t.mock.method(console, 'warn', () => {});
  queue(db, Buffer.from('invalid checkpoint with private data'));
  await retryDue(db, sources, async () => body);
  const history = db.prepare('SELECT * FROM collection_retry_log').get()!;
  assert.equal(history.outcome, 'exception');
  assert.equal(history.pending, 1);
  assert.doesNotMatch(JSON.stringify(history), /private/i);
  assert.equal(db.prepare('SELECT lease_until FROM collection_retry').get()?.lease_until, 0);
  db.prepare('UPDATE collection_retry SET due=0, checkpoint=?').run(deflateSync(JSON.stringify({ pages: {} })));
  db.exec("CREATE TRIGGER reject_log BEFORE INSERT ON collection_retry_log BEGIN SELECT RAISE(ABORT,'full'); END");
  let notified = false;
  await retryDue(db, sources, async () => body, undefined, () => { notified = true; });
  assert.equal(notified, true);
  assert.equal(db.prepare('SELECT count(*) n FROM collection_supplement').get()?.n, 1);
  assert.equal(db.prepare('SELECT count(*) n FROM collection_retry').get()?.n, 0);
});

test('only the latest 500 attempts remain', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  for (let i = 0; i < 505; i++) logRetry(db, { issue: window.issue, source: 'papers', scope: 'discovery' }, { started: Date.now() });
  const row = db.prepare('SELECT count(*) n,min(id) oldest,max(id) newest FROM collection_retry_log').get();
  assert.deepEqual([row?.n, row?.oldest, row?.newest], [500, 6, 505]);
});
