import assert from 'node:assert/strict';
import { test } from 'node:test';
import { acknowledgeSupplements, appendSupplements, finishCollection, recoveryState, retryDue, retryNotice } from '../src/app/collection-retry.js';
import { SourceHttpError } from '../src/collectors/arxiv.js';
import { loadPaperInterests } from '../src/app/paper-interests.js';
import { recordId, type SourceRecord } from '../src/app/publication.js';
import { scanDaily, type Sources } from '../src/collectors/daily.js';
import { issueWindow } from '../src/core/time.js';
import { openDatabase } from '../src/db/connection.js';

const window = issueWindow('2026-12-29');

function paperSources(groups: number, maxPages: number) {
  const interests = loadPaperInterests();
  interests.channels.authors.enabled = interests.channels.links.enabled = false;
  interests.retrieval.requestIntervalMs = 0;
  interests.retrieval.pageSize = 1;
  interests.retrieval.maxPages = maxPages;
  // Each set of 16 terms produces one search query.
  interests.topics = Array.from({ length: groups }, (_, i) => ({
    id: 'compiler/group-' + i, enabled: true,
    terms: Array.from({ length: 16 }, (_, j) => i || j ? 'pass' + i + 'x' + j : 'MLIR'),
  }));
  return {
    accounts: [], feeds: [], mirrors: [], repositories: [], paperAuthors: [], categories: [],
    paperCategories: ['cs.PL'], paperTracking: { interests, authors: [], linkScopes: [] },
  } satisfies Sources;
}

function searchFeed(total: number, hit: (query: string, start: number) => string | null) {
  return async (raw: string) => {
    const url = new URL(raw);
    const params = url.searchParams;
    if (url.hostname === 'rss.arxiv.org') return '<rss><channel><pubDate>' + window.until + '</pubDate></channel></rss>';
    if (params.get('sortBy') === 'lastUpdatedDate') return '<feed><opensearch:totalResults>0</opensearch:totalResults></feed>';
    if (url.pathname === '/search/') {
      const id = hit(params.get('query')!, Number(params.get('start')));
      const title = id ? 'MLIR compiler for GPUs' : 'Ocean circulation';
      return '<h1>Showing 1 of ' + total + ' results</h1><li class="arxiv-result"><p class="title">' + title + '</p>'
        + '<span class="abstract-full" id="' + (id ?? '2612.33333v1') + '-abstract-full">We study ' + title
        + '.<a class="is-size-7">Less</a></span></li>';
    }
    const ids = params.get('id_list')!.split(',');
    return '<feed><opensearch:totalResults>' + ids.length + '</opensearch:totalResults>' + ids.map(id =>
      '<entry><id>https://arxiv.org/abs/' + id + '</id><title>MLIR compiler for GPUs</title>'
      + '<summary>We present a new MLIR compiler.</summary><author><name>Example Author</name></author>'
      + '<published>2026-12-23T21:00:00Z</published></entry>').join('') + '</feed>';
  };
}

test('holiday retries complete the remaining pages once without polling RSS or escalating the delay', async t => {
  const holiday = issueWindow('2026-12-28');
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(holiday.until) + 40 * 60_000 });
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const sources = paperSources(10, 4);
  const seen = new Set<string>();
  const read = searchFeed(4, (query, start) => {
    seen.add(query + '/' + start);
    return null;
  });
  const state = recoveryState(db);
  const batch = await scanDaily(sources, holiday, 50, read, state);
  finishCollection(db, holiday.issue, sources, batch, state);
  assert.equal(seen.size, 14);
  db.exec("UPDATE collection_retry SET attempts=9 WHERE source='papers'");
  t.mock.timers.tick(300_000);
  await retryDue(db, () => sources, read);
  assert.equal(seen.size, 28);
  assert.equal(db.prepare('SELECT due FROM collection_retry').get()?.due, Date.now() + 300_000);
  t.mock.timers.tick(300_000);
  await retryDue(db, () => sources, read);
  assert.equal(seen.size, 40);
  assert.equal(retryNotice(db), '');
});

test('holiday pagination continues independently while rate-limited paper IDs wait for their retry', async t => {
  const holiday = issueWindow('2026-12-28');
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(holiday.until) + 40 * 60_000 });
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const sources = paperSources(8, 3);
  const id = '2612.11111v1';
  const read = searchFeed(3, (_, start) => start === 0 ? id : null);
  const state = recoveryState(db);
  const batch = await scanDaily(sources, holiday, 50, async url => {
    if (url.includes('id_list=')) throw new SourceHttpError(429, url, '3600');
    return read(url);
  }, state);
  finishCollection(db, holiday.issue, sources, batch, state);
  assert.equal(batch.records.length, 0);
  assert.equal(db.prepare("SELECT due FROM collection_retry WHERE scope LIKE 'metadata:%'").get()?.due, Date.now() + 3_600_000);
  assert.equal(db.prepare("SELECT due FROM collection_retry WHERE scope='discovery'").get()?.due, Date.now() + 300_000);
  assert.match(retryNotice(db), /2026-12-28 的论文版本核验/);
  assert.match(retryNotice(db), /2026-12-28 的论文检索/);
  t.mock.timers.tick(300_000);
  const calls: URL[] = [];
  await retryDue(db, () => sources, raw => { calls.push(new URL(raw)); return read(raw); });
  assert(calls.length > 0 && calls.every(url => url.pathname === '/search/'));
  assert.equal(db.prepare("SELECT due FROM collection_retry WHERE scope LIKE 'metadata:%'").get()?.due, Date.now() + 3_300_000);
  t.mock.timers.tick(3_300_000);
  await retryDue(db, () => sources, read);
  const records: SourceRecord[] = [];
  appendSupplements(db, holiday.issue, sources, { records, coverage: [] }, true);
  assert.deepEqual(records.map(r => r.externalId + r.revisionKey), [id]);
});

test('a search cooldown cannot skip a different query’s hit before metadata is requested', async t => {
  const holiday = issueWindow('2026-12-28');
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(holiday.until) + 40 * 60_000 });
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const sources = paperSources(1, 2);
  sources.paperTracking.interests.topics.push({
    id: 'compiler/routing', enabled: true, terms: ['routing'], requiresAny: ['DSL'],
  });
  const id = '2612.11111v1';
  const web = searchFeed(1, () => id);
  let limited = true, lookups = 0;
  const read = async (raw: string) => {
    const url = new URL(raw);
    if (url.searchParams.has('search_query')) {
      if (limited) throw new SourceHttpError(429, raw, '3600');
      return '<feed><opensearch:totalResults>0</opensearch:totalResults></feed>';
    }
    if (url.searchParams.has('id_list')) lookups++;
    return web(raw);
  };
  const state = recoveryState(db);
  const batch = await scanDaily(sources, holiday, 50, read, state);
  finishCollection(db, holiday.issue, sources, batch, state);
  assert.equal(lookups, 0);
  assert(batch.coverage.some(row => row.source === 'paper-metadata' && row.scope === id && row.status === 'failed'));
  assert.equal(db.prepare('SELECT due FROM collection_retry').get()?.due, Date.now() + 3_600_000);
  limited = false;
  t.mock.timers.tick(3_600_000);
  await retryDue(db, () => sources, read);
  assert.equal(lookups, 1);
  const records: SourceRecord[] = [];
  appendSupplements(db, holiday.issue, sources, { records, coverage: [] }, true);
  assert.deepEqual(records.map(r => r.externalId + r.revisionKey), [id]);
  assert.equal(retryNotice(db), '');
});

test('a page that cannot start before the pacing deadline is resumed, not discarded', async t => {
  const holiday = issueWindow('2026-12-28');
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(holiday.until) + 40 * 60_000 });
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const sources = paperSources(1, 2);
  sources.paperTracking.interests.retrieval.requestIntervalMs = 60_000;
  const pages: number[] = [];
  const read = searchFeed(2, (_, page) => { pages.push(page); return null; });
  const state = recoveryState(db);
  const batch = await scanDaily(sources, holiday, 50, read, state);
  finishCollection(db, holiday.issue, sources, batch, state);
  assert.deepEqual(pages, [0]);
  t.mock.timers.tick(300_000);
  await retryDue(db, () => sources, read);
  assert.deepEqual(pages, [0, 1]);
  assert.equal(retryNotice(db), '');
});

test('paper retries refresh the first pages and reach deeper hits beyond the first 14 queries', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(window.until) + 40 * 60_000 });
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const sources = paperSources(8, 3);
  const late = '2612.11111v1', deep = '2612.22222v1';
  const calls: { query: string; start: number }[][] = [[], [], []];
  let round = 0;
  const read = searchFeed(3, (query, start) => {
    calls[round].push({ query, start });
    return start === 2 ? deep : start === 0 && round > 0 ? late : null;
  });
  const initial = recoveryState(db);
  const batch = await scanDaily(sources, window, 50, read, initial);
  finishCollection(db, window.issue, sources, batch, initial);
  assert.equal(calls[0].length, 14);
  assert.deepEqual(batch.records, []);
  const firstPages = (n: number) => calls[n].filter(call => call.start === 0).map(call => call.query).sort();
  assert.equal(new Set(firstPages(0)).size, 8);
  const received: string[] = [];
  for (round = 1; round <= 2; round++) {
    const due = db.prepare("SELECT due FROM collection_retry WHERE source='papers'").get()?.due;
    assert(typeof due === 'number' && due > Date.now());
    t.mock.timers.tick(due - Date.now());
    await retryDue(db, () => sources, read);
    assert(calls[round].length <= 14);
    assert.deepEqual(firstPages(round), firstPages(0), 'every first page must be fetched again');
    const records: SourceRecord[] = [];
    appendSupplements(db, window.issue, sources, { records, coverage: [] }, true);
    received.push(...records.map(r => r.externalId + r.revisionKey));
    acknowledgeSupplements(db, window.issue, records.map(recordId), true);
    if (round === 1) assert(received.includes(late));
  }
  assert(calls.slice(1).flat().some(call => call.start === 2), 'the same second pages must not consume every retry');
  assert.deepEqual(received.sort(), [late, deep], 'each new version is queued once even when it recurs across searches and retries');
});

test('more groups than the request budget can each reach page two and edited queries restart at page one', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(window.until) + 40 * 60_000 });
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const sources = paperSources(16, 2);
  const topics = sources.paperTracking.interests.topics;
  const queries = new Map<string, number[]>();
  let requests = 0;
  const read = searchFeed(2, (query, start) => {
    requests++;
    const term = query.split('"')[1];
    const pages = queries.get(term) ?? [];
    pages.push(start);
    queries.set(term, pages);
    return null;
  });
  const initial = recoveryState(db);
  const batch = await scanDaily(sources, window, 50, read, initial);
  finishCollection(db, window.issue, sources, batch, initial);
  assert.equal(queries.size, 14);
  // Keep the direction ID unchanged. Its stale offset must not skip the edited query's first page.
  const changed = topics.find(topic => queries.has(topic.terms[0]))!;
  const old = changed.terms[0];
  changed.terms[0] = 'autodiff';
  for (let retry = 0; retry < 2; retry++) {
    requests = 0;
    const due = db.prepare("SELECT due FROM collection_retry WHERE source='papers'").get()?.due;
    assert(typeof due === 'number' && due > Date.now());
    t.mock.timers.tick(due - Date.now());
    await retryDue(db, () => sources, read);
    assert(requests <= 14);
  }
  assert.deepEqual(queries.get(old), [0]);
  for (const { terms } of topics) {
    assert.deepEqual(queries.get(terms[0])?.slice(0, 2), [0, 1], terms[0] + ' should reach both pages in order');
  }
});
