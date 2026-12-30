import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { appendSupplements, finishCollection, recoveryState, retryDue, retryNotice } from '../src/app/collection-retry.js';
import { loadPaperInterests } from '../src/app/paper-interests.js';
import { recordSection, type SourceRecord } from '../src/app/publication.js';
import { SourceHttpError } from '../src/collectors/arxiv.js';
import { scanDaily, type Sources } from '../src/collectors/daily.js';
import { issueWindow } from '../src/core/time.js';
import { openDatabase } from '../src/db/connection.js';

const window = issueWindow('2026-12-24');
const rssUrl = 'https://rss.arxiv.org/rss/cs.PL';
const first = '2612.12001v1', cross = '2612.12002v1';
const revision = '2611.11001v2', llvm = '2611.11002v2', both = '2611.11003v3';
const updated = '2026-12-22T20:00:00.000Z';

function sources() {
  const interests = loadPaperInterests();
  interests.channels.links.enabled = false;
  interests.channels.authors.enabled = interests.channels.topics.enabled = true;
  interests.retrieval.requestIntervalMs = 0;
  interests.topics = [
    { id: 'compiler/mlir', enabled: true, terms: ['MLIR'] },
    { id: 'compiler/llvm', enabled: true, terms: ['LLVM'] },
  ];
  return {
    accounts: [], feeds: [], mirrors: [], repositories: [], paperAuthors: [], categories: [],
    paperCategories: ['cs.PL'], paperTracking: { interests, authors: ['Morgan Researcher'], linkScopes: [] },
  } satisfies Sources;
}

function title(id: string) {
  return (id === llvm ? 'LLVM' : id === both ? 'MLIR and LLVM' : 'MLIR') + ' compiler optimizations';
}

function rss(ids: string[]) {
  return '<rss><channel><pubDate>' + window.until + '</pubDate>' + ids.map(id =>
    '<item><guid>oai:arXiv.org:' + id + '</guid><link>https://arxiv.org/abs/' + id + '</link>'
    + '<title>' + title(id) + '</title>'
    + '<description>Abstract: We present ' + title(id) + '.</description><category>cs.PL</category>'
    + '<dc:creator>Riley Author, Taylor Writer</dc:creator><arxiv:announce_type>'
    + (id === first ? 'new' : id === cross ? 'cross' : 'replace') + '</arxiv:announce_type></item>'
  ).join('') + '</channel></rss>';
}

function atom(ids: string[]) {
  return '<feed><opensearch:totalResults>' + ids.length + '</opensearch:totalResults>' + ids.map(id =>
    '<entry><id>https://arxiv.org/abs/' + id + '</id><title>' + title(id) + '</title>'
    + '<author><name>Riley Author</name></author><author><name>Taylor Writer</name></author>'
    + '<summary>We present ' + title(id) + '.</summary><category term="cs.PL"/>'
    + '<published>' + (id.endsWith('v1') ? updated : '2026-11-12T20:00:00Z') + '</published>'
    + '<updated>' + updated + '</updated></entry>'
  ).join('') + '</feed>';
}

function transport(feed: string[], metadata: (ids: string[], url: string) => string = atom) {
  const calls: string[] = [];
  const read = async (raw: string) => {
    const url = new URL(raw);
    if (raw === rssUrl) {
      calls.push('RSS');
      return rss(feed);
    }
    if (url.searchParams.get('search_query')?.includes('au:"Morgan Researcher"')) {
      calls.push('authors');
      return atom([]);
    }
    const ids = url.searchParams.get('id_list');
    if (url.hostname === 'export.arxiv.org' && ids) {
      calls.push(ids);
      return metadata(ids.split(','), raw);
    }
    calls.push(raw);
    if (url.pathname.startsWith('/abs/')) throw new DOMException('abstract timed out', 'TimeoutError');
    throw Error('Unexpected request ' + raw);
  };
  return { calls, read };
}

async function collect(t: TestContext, mock: ReturnType<typeof transport>) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(window.until) + 40 * 60_000 });
  const db = openDatabase(':memory:');
  t.after(() => { if (db.isOpen) db.close(); });
  const current = sources();
  const state = recoveryState(db);
  const batch = await scanDaily(current, window, 50, mock.read, state);
  const notice = finishCollection(db, window.issue, current, batch, state);
  return { db, batch, notice };
}

// Transfer only durable queue rows to a fresh connection, leaving the checkpoint opaque.
function restart(t: TestContext, previous: DatabaseSync) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  for (const table of ['collection_retry', 'collection_retry_seen', 'collection_cooldown']) {
    for (const row of previous.prepare('SELECT * FROM ' + table).all()) {
      const values = Object.values(row);
      db.prepare('INSERT INTO ' + table + ' VALUES (' + values.map(() => '?').join(',') + ')').run(...values);
    }
  }
  previous.close();
  return db;
}

const version = (r: SourceRecord) => r.externalId + r.revisionKey;

function supplements(db: DatabaseSync, current: Sources) {
  const records: SourceRecord[] = [];
  appendSupplements(db, window.issue, current, { records, coverage: [] }, true);
  return records;
}

test('a normal RSS batch admits signed new v1 directly and verifies replacements and cross-lists by exact ID', async t => {
  const mock = transport([first, revision, cross]);
  const { db, batch } = await collect(t, mock);
  assert.deepEqual(mock.calls, ['RSS', 'authors', [revision, cross].join(',')]);
  assert.deepEqual(batch.records.map(version).sort(), [revision, first, cross]);
  const direct = batch.records.find(r => version(r) === first)!;
  assert.deepEqual(direct.payload.authors, ['Riley Author', 'Taylor Writer']);
  assert.deepEqual(direct.published, { precision: 'instant', utc: window.until });
  assert.equal(direct.submitted, null);
  assert.equal(recordSection(direct, window), 'new');
  for (const paper of batch.records.filter(r => r !== direct)) {
    assert.deepEqual(paper.submitted, { precision: 'instant', utc: updated });
    assert.equal(recordSection(paper, window), 'recent');
  }
  assert.equal(retryNotice(db), '');
});

test('a metadata-only 429 survives restart, waits for Retry-After and notifies once for the recovered version', async t => {
  const initial = transport([first, revision], (_, url) => { throw new SourceHttpError(429, url, '3600'); });
  const { db: original, batch } = await collect(t, initial);
  assert.deepEqual(initial.calls, ['RSS', 'authors', revision]);
  assert.deepEqual(batch.records.map(version), [first]);
  assert(batch.coverage.some(c => c.source === 'paper-metadata' && c.scope === revision && c.status === 'failed'));
  const db = restart(t, original);
  const restored = transport([]);
  const notifications: string[] = [];
  const retry = () => retryDue(db, sources, restored.read, undefined, issue => notifications.push(issue));
  t.mock.timers.tick(3_599_999);
  await retry();
  assert.deepEqual(restored.calls, []);
  assert.deepEqual(notifications, []);
  t.mock.timers.tick(1);
  await retry();
  await retry();
  assert.deepEqual(restored.calls, [revision]);
  assert.deepEqual(notifications, [window.issue]);
  const recovered = supplements(db, sources());
  assert.deepEqual(recovered.map(version), [revision]);
  assert.deepEqual(recovered[0].submitted, { precision: 'instant', utc: updated });
  assert.deepEqual(recovered[0].payload.discoveredBy, [{ channel: 'topics', scope: 'compiler/mlir', url: rssUrl }]);
  assert.equal(retryNotice(db), '');
});

test('partial Atom responses preserve the successful ID and repeated timeouts back off only the missing ID', async t => {
  const initial = transport([revision, llvm], ids => atom(ids.filter(id => id !== llvm)));
  const { db, batch } = await collect(t, initial);
  assert.deepEqual(batch.records.map(version), [revision]);
  assert.deepEqual(initial.calls.slice(0, 3), ['RSS', 'authors', [revision, llvm].join(',')]);
  assert(initial.calls.slice(3).every(call => call === llvm || call === 'https://arxiv.org/abs/' + llvm));
  const slow = transport([], () => { throw new DOMException('metadata timed out', 'TimeoutError'); });
  const notifications: string[] = [];
  const retry = (mock: ReturnType<typeof transport>) =>
    retryDue(db, sources, mock.read, undefined, issue => notifications.push(issue));
  t.mock.timers.tick(60_000);
  await retry(slow);
  assert.deepEqual([...new Set(slow.calls)], [llvm]);
  const restored = transport([]);
  t.mock.timers.tick(119_999);
  await retry(restored);
  assert.deepEqual(restored.calls, []);
  assert.deepEqual(notifications, []);
  t.mock.timers.tick(1);
  await retry(restored);
  assert.deepEqual(restored.calls, [llvm]);
  assert.deepEqual(notifications, [window.issue]);
  assert.deepEqual(supplements(db, sources()).map(version), [llvm]);
  assert.equal(retryNotice(db), '');
});

test('metadata recovery drops disabled topics while preserving other matches for the same paper', async t => {
  const initial = transport([llvm, both], (_, url) => { throw new SourceHttpError(429, url, '600'); });
  const { db } = await collect(t, initial);
  assert.deepEqual(initial.calls, ['RSS', 'authors', [llvm, both].join(',')]);
  const current = sources();
  current.paperTracking.interests.topics[1].enabled = false;
  const restored = transport([]);
  t.mock.timers.tick(600_000);
  await retryDue(db, () => current, restored.read);
  const recovered = supplements(db, current);
  assert.deepEqual(recovered.map(version), [both]);
  assert.deepEqual(recovered[0].payload.discoveredBy, [{ channel: 'topics', scope: 'compiler/mlir', url: rssUrl }]);
  assert.equal(retryNotice(db), '');
});

test('one failed batch and any unsent batches wait without misreporting an RSS outage', async t => {
  const ids = Array.from({ length: 22 }, (_, i) => '2611.' + (12000 + i) + 'v2');
  const initial = transport([first, ...ids], (_, url) => { throw new SourceHttpError(429, url, '300'); });
  const { db, batch, notice } = await collect(t, initial);
  assert.deepEqual(batch.records.map(version), [first]);
  assert.equal(batch.coverage.find(row => row.source === 'paper-rss')?.status, 'complete');
  assert.equal(initial.calls.length, 3);
  assert.equal(initial.calls[2].split(',').length, 20);
  assert.match(notice, /^1 项收到限流响应，1 项因限流暂停请求/);
  assert.match(notice, /2026-12-24 的部分论文版本和时间尚未核实/);
  assert.doesNotMatch(notice, /论文检索|RSS/);
  const restored = transport([]);
  t.mock.timers.tick(300_000);
  await retryDue(db, sources, restored.read);
  assert.deepEqual(restored.calls.map(call => call.split(',').length), [20, 2]);
  assert.deepEqual(restored.calls.flatMap(call => call.split(',')).sort(), ids);
  assert.deepEqual(supplements(db, sources()).map(version).sort(), ids);
  assert.equal(retryNotice(db), '');
});

test('a malformed API response retries the exact version without re-reading discovery', async t => {
  const { db, batch } = await collect(t, transport([first, revision], () => '<html>upstream unavailable</html>'));
  assert.deepEqual(batch.records.map(version), [first]);
  const restored = transport([]);
  t.mock.timers.tick(300_000);
  await retryDue(db, sources, restored.read);
  assert.deepEqual(restored.calls, [revision]);
  assert.deepEqual(supplements(db, sources()).map(version), [revision]);
  assert.equal(retryNotice(db), '');
});

test('RSS keeps all creator fields and sends a first release with missing authors for independent verification', async t => {
  const unsigned = '2612.12003v1';
  const xml = rss([first, unsigned])
    .replace('Riley Author, Taylor Writer', 'Riley Author</dc:creator><dc:creator>Taylor Writer')
    .replace('<dc:creator>Riley Author, Taylor Writer</dc:creator><arxiv:announce_type>replace', '<arxiv:announce_type>new');
  const mock = transport([], (_, url) => { throw new SourceHttpError(429, url, '60'); });
  const { db, batch } = await collect(t, { ...mock, read: async url => url === rssUrl ? xml : mock.read(url) });
  assert.deepEqual(mock.calls, ['authors', unsigned]);
  assert.deepEqual(batch.records.map(version), [first]);
  assert.deepEqual(batch.records[0].payload.authors, ['Riley Author', 'Taylor Writer']);
  t.mock.timers.tick(60_000);
  const restored = transport([]);
  await retryDue(db, sources, restored.read);
  assert.deepEqual(restored.calls, [unsigned]);
  const [paper] = supplements(db, sources());
  assert.deepEqual(paper.submitted, { precision: 'instant', utc: updated });
  assert.deepEqual(paper.published, { precision: 'instant', utc: window.until });
  assert.equal(recordSection(paper, window), 'new');
});

test('a retry verifies the byline of an OpenAlex author resolved from an anchor without repeating the author search', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(window.until) + 40 * 60_000 });
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const current = sources();
  current.paperTracking.interests.channels.topics.enabled = false;
  current.paperTracking.authors = ['Riley Author'];
  const anchorPaper = '2511.10001';
  const tracking: Sources = { ...current, paperCategories: [], paperTracking: { ...current.paperTracking,
    authorProfiles: [{ name: 'Riley Author', aliases: [], anchorPaper }] } };
  const state = recoveryState(db);
  const id = revision.slice(0, -2);
  const batch = await scanDaily(tracking, window, 50, async raw => {
    const url = new URL(raw);
    if (url.hostname === 'api.openalex.org') {
      const paper = url.searchParams.get('filter')!.startsWith('doi:') ? anchorPaper : id;
      return JSON.stringify({ meta: { count: 1 }, results: [{ id: 'https://openalex.org/W101', title: 'MLIR compiler',
        doi: '10.48550/arxiv.' + paper, authorships: [{ author: { id: 'A100', display_name: 'Riley Author' } }] }] });
    }
    assert.equal(url.searchParams.get('id_list'), id);
    throw new SourceHttpError(429, raw, '60');
  }, state);
  finishCollection(db, window.issue, tracking, batch, state);
  const restored = transport([], () => atom([revision]));
  t.mock.timers.tick(60_000);
  await retryDue(db, () => tracking, restored.read);
  assert.deepEqual(restored.calls, [id]);
  assert.deepEqual(supplements(db, tracking).map(version), [revision]);
});
