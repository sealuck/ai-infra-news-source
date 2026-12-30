import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { deflateSync } from 'node:zlib';
import { acknowledgeSupplements, appendSupplements, finishCollection, recoveryState, retryDue, retryNotice } from '../src/app/collection-retry.js';
import { SourceHttpError } from '../src/collectors/arxiv.js';
import { loadPaperInterests, paperInterestHash } from '../src/app/paper-interests.js';
import { newsPolicy } from '../src/app/news-policy.js';
import { recordId, type SourceRecord } from '../src/app/publication.js';
import { scanDaily, type Sources } from '../src/collectors/daily.js';
import { restoreRss } from '../src/collectors/paper-search.js';
import { hash } from '../src/core/json.js';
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

function advanceToRetry(t: TestContext, db: DatabaseSync) {
  const due = db.prepare("SELECT due FROM collection_retry WHERE source='papers' AND scope='discovery'").get()?.due;
  assert(typeof due === 'number' && due > Date.now());
  t.mock.timers.tick(due - Date.now());
}

function atom(ids: string[]) {
  return '<feed><opensearch:totalResults>' + ids.length + '</opensearch:totalResults>' + ids.map(id =>
    '<entry><id>https://arxiv.org/abs/' + id + '</id><title>MLIR compiler for GPUs</title>'
    + '<summary>We present a new MLIR compiler.</summary><author><name>Example Author</name></author>'
    + '<published>2026-12-23T21:00:00Z</published></entry>').join('') + '</feed>';
}

function searchFeed(total: number, hit: (query: string, start: number) => string | null, until = window.until) {
  return async (raw: string) => {
    const url = new URL(raw);
    const params = url.searchParams;
    if (url.hostname === 'rss.arxiv.org') return '<rss><channel><pubDate>' + until + '</pubDate></channel></rss>';
    if (params.get('sortBy') === 'lastUpdatedDate') return atom([]);
    if (url.pathname === '/search/advanced') {
      const id = hit(params.get('terms-0-term')!, Number(params.get('start')));
      const title = id ? 'MLIR compiler for GPUs' : 'Ocean circulation';
      return '<h1>Showing 1 of ' + total + ' results</h1><li class="arxiv-result"><p class="title">' + title + '</p>'
        + '<span class="abstract-full" id="' + (id ?? '2612.33333v1') + '-abstract-full">We study ' + title
        + '.<a class="is-size-7">Less</a></span></li>';
    }
    return atom(params.get('id_list')!.split(','));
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
  assert(calls.length > 0 && calls.every(url => url.pathname === '/search/advanced'));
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

test('retries reach deep hits once and skip every completed topic page while waiting for RSS', async t => {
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
  assert.equal(new Set(calls[0].filter(call => call.start === 0).map(call => call.query)).size, 8);
  const received: string[] = [];
  for (round = 1; round <= 2; round++) {
    advanceToRetry(t, db);
    await retryDue(db, () => sources, read);
    const records: SourceRecord[] = [];
    appendSupplements(db, window.issue, sources, { records, coverage: [] }, true);
    received.push(...records.map(r => r.externalId + r.revisionKey));
    acknowledgeSupplements(db, window.issue, records.map(recordId), true);
  }
  assert.deepEqual(calls.map(group => group.length), [14, 10, 0]);
  assert.equal(new Set(calls.flat().map(call => call.query + '/' + call.start)).size, 24);
  assert.deepEqual(received, [deep]);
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
    advanceToRetry(t, db);
    await retryDue(db, () => sources, read);
    assert(requests <= 14);
  }
  assert.deepEqual(queries.get(old), [0]);
  for (const { terms } of topics) {
    assert.deepEqual(queries.get(terms[0])?.slice(0, 2), [0, 1], terms[0] + ' should reach both pages in order');
  }
});

test('a known topic total beyond maxPages continues from the next offset in a later round', async t => {
  const holiday = issueWindow('2026-12-28');
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(holiday.until) + 40 * 60_000 });
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const sources = paperSources(1, 2);
  const pages: number[] = [];
  const id = '2612.44444v1';
  const read = searchFeed(4, (_, start) => {
    pages.push(start);
    return start === 3 ? id : null;
  });
  const state = recoveryState(db);
  const batch = await scanDaily(sources, holiday, 50, read, state);
  finishCollection(db, holiday.issue, sources, batch, state);
  assert.deepEqual(pages, [0, 1]);
  assert.deepEqual(batch.records, []);
  advanceToRetry(t, db);
  await retryDue(db, () => sources, read);
  assert.deepEqual(pages, [0, 1, 2, 3]);
  const records: SourceRecord[] = [];
  appendSupplements(db, holiday.issue, sources, { records, coverage: [] }, true);
  assert.deepEqual(records.map(r => r.externalId + r.revisionKey), [id]);
  assert.equal(retryNotice(db), '');
});

test('only the stalled topic moves to Atom after two rounds without progress', async t => {
  const holiday = issueWindow('2026-12-28');
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(holiday.until) + 40 * 60_000 });
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const sources = paperSources(2, 3);
  const id = '2612.11111v1';
  const calls: URL[][] = [[], [], []];
  let round = 0;
  const read = async (raw: string) => {
    const url = new URL(raw);
    calls[round].push(url);
    if (url.pathname === '/search/advanced') {
      if (url.searchParams.get('terms-0-term')?.includes('"MLIR"')) throw new SourceHttpError(503, raw, '20');
      return '<h1>No results</h1>';
    }
    if (url.searchParams.has('search_query')) return atom([id]);
    throw Error('Unexpected request ' + raw);
  };
  const state = recoveryState(db);
  const batch = await scanDaily(sources, holiday, 50, read, state);
  finishCollection(db, holiday.issue, sources, batch, state);
  for (round = 1; round <= 2; round++) {
    advanceToRetry(t, db);
    await retryDue(db, () => sources, read);
  }
  assert.deepEqual(calls.map(group => group.map(url => url.pathname)), [
    ['/search/advanced', '/search/advanced'], ['/search/advanced'], ['/api/query'],
  ]);
  assert.equal(calls[0].filter(url => url.searchParams.get('terms-0-term')?.includes('"pass1x0"')).length, 1);
  assert.match(calls[1][0].searchParams.get('terms-0-term')!, /"MLIR"/);
  const fallback = calls[2][0];
  assert.equal(fallback.hostname, 'export.arxiv.org');
  assert.equal(fallback.searchParams.get('start'), '0');
  const logs = db.prepare('SELECT details_json FROM collection_retry_log ORDER BY id').all()
    .map(row => JSON.parse(String(row.details_json)).groups);
  assert.deepEqual(logs.map(groups => groups.length), [1, 1]);
  assert.equal(logs[0][0].stalled, 2);
  assert.equal(logs[0][0].switched, true);
  assert.equal(logs[1][0].group, logs[0][0].group);
  assert.equal(logs[1][0].fallback, true);
  assert.equal(logs[1][0].done, true);
  assert.match(fallback.searchParams.get('search_query')!, /all:"MLIR".*submittedDate:\[202612210500 TO 202612280500\]/);
  const records: SourceRecord[] = [];
  appendSupplements(db, holiday.issue, sources, { records, coverage: [] }, true);
  assert.deepEqual(records.map(r => r.externalId + r.revisionKey), [id]);
  assert.equal(retryNotice(db), '');
});

test('legacy snapshots retain truncation and require coverage of the requested categories', () => {
  const row = { id: '2612.12345v1', title: 'MLIR compiler', abstract: 'Compiler for GPUs' };
  const snapshot = { announced: window.until, url: 'https://rss.arxiv.org/rss/cs.PL+cs.DC', rows: [row] };
  assert.deepEqual(restoreRss(snapshot, ['cs.PL']), {
    announced: window.until, itemCount: 1, rows: [{ ...row, authors: [] }],
  });
  assert.equal(restoreRss({ ...snapshot, itemCount: 2000 }, ['cs.DC', 'cs.PL']).itemCount, 2000);
  assert.equal(restoreRss(snapshot, ['cs.PL', 'cs.AR']).rows.length, 0);
  assert.equal(restoreRss({ ...snapshot, rows: [{ ...row, abstract: '' }] }, ['cs.PL']).rows.length, 0);
});

test('legacy recovery reuses completed scopes and skips later decisions only for the reviewed version', async t => {
  const issue = issueWindow('2036-12-29');
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(issue.until) + 90_000_000 });
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const sources = paperSources(1, 4);
  sources.paperCategories.push('cs.DC');
  db.prepare("INSERT INTO run VALUES ('r','fixture',?,?,?,?)").run(issue.issue, issue.timeZone, issue.from, issue.until);
  db.exec(`INSERT INTO source_run VALUES ('a','r','paper-updates','cs.PL','complete',NULL,NULL),
    ('b','r','paper-updates','cs.DC','failed',NULL,'timeout')`);
  const id = '3612.23456';
  const policy = hash([newsPolicy.hash, paperInterestHash(sources.paperTracking.interests)]);
  db.prepare("INSERT INTO paper_decision VALUES ('m','2036-12-30',?,'v1',?,'unrelated','Reviewed later',NULL)").run(id, policy);
  db.prepare("INSERT INTO collection_retry(issue,source,scope,due,attempts,checkpoint) VALUES (?,'papers','discovery',0,31,?)")
    .run(issue.issue, deflateSync(JSON.stringify({ pages: {}, paperSearchPages: {} })));
  const calls: URL[] = [];
  const read = searchFeed(2, (_, start) => id + 'v' + (start + 1), issue.until);
  await retryDue(db, () => sources, async raw => {
    calls.push(new URL(raw));
    return (await read(raw)).replace('2026-12-23', '2036-12-23')
      .replace('</entry>', '<updated>2036-12-28T18:00:00Z</updated></entry>');
  });
  assert.deepEqual(calls.filter(url => url.searchParams.has('search_query')).map(url => url.searchParams.get('search_query')),
    ['(cat:cs.DC)']);
  assert.equal(calls.some(url => url.hostname === 'rss.arxiv.org'), false);
  assert.deepEqual(calls.filter(url => url.searchParams.has('id_list')).map(url => url.searchParams.get('id_list')), [id + 'v2']);
  assert.equal(db.prepare('SELECT count(*) AS n FROM collection_supplement').get()?.n, 1);
  assert.equal(retryNotice(db), '');
});

test('after 24 hours pagination continues for the original issue and only added categories are scanned', async t => {
  // Use a scheduled weekday without an existing local RSS snapshot.
  const issue = issueWindow('2036-12-29');
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(issue.until) + 40 * 60_000 });
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const sources = paperSources(10, 4);
  const calls: URL[] = [];
  const pages: string[][] = [[], [], []];
  let round = 0;
  const feed = searchFeed(4, (query, start) => {
    pages[round].push(query + '/' + start);
    return null;
  }, issue.until);
  const read = (raw: string) => {
    calls.push(new URL(raw));
    return feed(raw);
  };
  const state = recoveryState(db);
  const batch = await scanDaily(sources, issue, 50, read, state);
  finishCollection(db, issue.issue, sources, batch, state);
  sources.paperCategories.push('cs.DC');
  t.mock.timers.tick(86_400_000);
  round++;
  await retryDue(db, () => sources, read);
  advanceToRetry(t, db);
  round++;
  await retryDue(db, () => sources, read);
  assert.deepEqual(pages.map(group => group.length), [14, 14, 12]);
  assert.equal(new Set(pages.flat()).size, 40);
  assert.equal(calls.filter(url => url.hostname === 'rss.arxiv.org').length, 1);
  const updates = calls.filter(url => url.searchParams.get('sortBy') === 'lastUpdatedDate');
  assert.deepEqual(updates.map(url => url.searchParams.get('search_query')), ['(cat:cs.PL)', '(cat:cs.DC)']);
  const searches = calls.filter(url => url.pathname === '/search/advanced');
  assert(searches.every(url => url.searchParams.get('date-from_date') === '2036-12-22'
    && url.searchParams.get('date-to_date') === issue.issue));
  assert.equal(retryNotice(db), '');
});
