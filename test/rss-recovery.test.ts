import assert from 'node:assert/strict';
import { test } from 'node:test';
import { acknowledgeSupplements, appendSupplements, finishCollection, recoveryState, retryDue } from '../src/app/collection-retry.js';
import { loadPaperInterests } from '../src/app/paper-interests.js';
import { recordId, recordSection, type SourceRecord } from '../src/app/publication.js';
import { scanCategoryUpdates } from '../src/collectors/arxiv-updates.js';
import { scanDaily, type Sources } from '../src/collectors/daily.js';
import { issueWindow } from '../src/core/time.js';
import { openDatabase } from '../src/db/connection.js';

const window = issueWindow('2026-12-24');
const papers = {
  '2612.12345v1': { title: 'Distributed quantum computing', published: '2026-12-23T21:00:00Z' },
  '2611.10001v2': { title: 'An MLIR compiler for GPUs', published: '2026-11-15T12:00:00Z', updated: '2026-12-22T20:00:00Z' },
  '2612.12346v1': { title: 'MLIR compiler for TPUs', published: '2026-12-23T22:00:00Z' },
  '2612.12347v1': { title: 'At cutoff', published: window.until },
  '2612.12348v1': { title: 'At lower bound', published: '2026-12-22T05:00:00Z' },
  '2612.12349v1': { title: 'Before lower bound', published: '2026-12-22T04:59:59Z' },
};
type Id = keyof typeof papers;

function atom(ids: Id[], total = ids.length) {
  return '<feed><opensearch:totalResults>' + total + '</opensearch:totalResults>' + ids.map(id => {
    const p = papers[id];
    return '<entry><id>https://arxiv.org/abs/' + id + '</id><title>' + p.title + '</title>'
      + '<author><name>Example Author</name></author><summary>We present ' + p.title + '.</summary>'
      + '<published>' + p.published + '</published><updated>' + ('updated' in p ? p.updated : p.published)
      + '</updated><category term="cs.PL"/></entry>';
  }).join('') + '</feed>';
}

function rss(ids: Id[]) {
  return '<rss><channel><pubDate>' + window.until + '</pubDate>' + ids.map(id =>
    '<item><guid>oai:arXiv.org:' + id + '</guid><title>' + papers[id].title + '</title>'
    + '<description>Abstract: We present ' + papers[id].title + '.</description><category>cs.PL</category>'
    + '<arxiv:announce_type>' + (id.endsWith('v1') ? 'new' : 'replace') + '</arxiv:announce_type></item>'
  ).join('') + '</channel></rss>';
}

function paperSources(): Sources {
  const interests = loadPaperInterests();
  interests.channels.authors.enabled = interests.channels.links.enabled = false;
  interests.retrieval.requestIntervalMs = 0;
  interests.topics = [
    { id: 'compiler/mlir', enabled: true, terms: ['MLIR'] },
    { id: 'compiler/other', enabled: false, terms: ['quantum'] },
  ];
  return {
    accounts: [], feeds: [], mirrors: [], repositories: [], paperAuthors: [], categories: [],
    paperCategories: ['cs.PL', 'cs.DC'], paperTracking: { interests, authors: [], linkScopes: [] },
  };
}

test('category paging advances by received entries and deduplicates versions inside the 48-hour window', async () => {
  const starts: number[] = [];
  const ids: string[] = [];
  const result = await scanCategoryUpdates(['cs.PL'], window.until, async raw => {
    const start = Number(new URL(raw).searchParams.get('start'));
    starts.push(start);
    if (start === 0) return atom(['2612.12347v1', '2612.12345v1'], 100);
    if (start === 2) return atom(['2612.12345v1', '2611.10001v2', '2612.12348v1'], 100);
    if (start === 5) return atom(['2612.12349v1'], 100);
    throw Error('Unexpected page');
  }, paper => ids.push(paper.id));
  assert.deepEqual(starts, [0, 2, 5]);
  assert.deepEqual(ids, ['2612.12345v1', '2611.10001v2', '2612.12348v1']);
  assert.deepEqual([result.pages, result.count, result.error], [3, 3, null]);
});

test('a failed category page keeps earlier revisions and leaves dated keyword discovery available', async () => {
  const calls: string[] = [];
  const result = await scanDaily(paperSources(), window, 1, async raw => {
    const url = new URL(raw);
    if (url.hostname === 'rss.arxiv.org') return rss([]);
    if (url.searchParams.get('sortBy') === 'lastUpdatedDate') {
      const start = url.searchParams.get('start');
      calls.push('updates ' + start);
      if (start === '0') return atom(['2611.10001v2'], 2);
      throw Error('Second page unavailable');
    }
    if (url.hostname === 'arxiv.org' && url.pathname === '/search/advanced') {
      calls.push('search');
      return '<h1>Showing 1 results</h1><li class="arxiv-result"><p class="title">MLIR compiler for TPUs</p>'
        + '<span class="abstract-full" id="2612.12346v1-abstract-full">We introduce an MLIR compiler.'
        + '<a class="is-size-7">Less</a></span></li>';
    }
    const ids = url.searchParams.get('id_list')!.split(',') as Id[];
    calls.push(...ids);
    return atom(ids);
  });
  assert.deepEqual(calls, ['updates 0', 'updates 1', 'search', '2612.12346v1']);
  assert.equal(result.coverage.find(row => row.source === 'paper-updates')?.status, 'partial');
  assert.deepEqual(result.records.map(r => r.externalId + r.revisionKey).sort(), ['2611.10001v2', '2612.12346v1']);
});

test('a slow category page retries the same offset at half size without replaying earlier pages', async () => {
  const calls: string[] = [];
  const ids: string[] = [];
  const result = await scanCategoryUpdates(['cs.PL'], window.until, async raw => {
    const q = new URL(raw).searchParams;
    calls.push(q.get('start') + '/' + q.get('max_results'));
    if (calls.length === 1) return atom(['2612.12345v1'], 2);
    if (calls.length === 2) throw new DOMException('transfer timed out', 'TimeoutError');
    return atom(['2611.10001v2'], 2);
  }, p => ids.push(p.id));
  assert.deepEqual(calls, ['0/500', '1/500', '1/250']);
  assert.deepEqual(ids, ['2612.12345v1', '2611.10001v2']);
  assert.equal(result.error, null);
});

test('a slow update scan can finish after 60 seconds without starving keyword discovery', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(window.until) + 40 * 60_000 });
  let pages = 0, searched = false;
  const result = await scanDaily(paperSources(), window, 1, async raw => {
    const url = new URL(raw);
    if (url.hostname === 'rss.arxiv.org') return rss([]);
    if (url.searchParams.get('sortBy') === 'lastUpdatedDate') {
      t.mock.timers.tick(13_000);
      return atom([++pages === 6 ? '2611.10001v2' : '2612.12345v1'], 6);
    }
    if (url.pathname === '/search/advanced') {
      searched = true;
      return '<h1>No results</h1>';
    }
    assert.fail('Unexpected request: ' + raw);
  });
  assert.equal(pages, 6);
  assert.equal(searched, true);
  assert.deepEqual(result.records.map(r => r.externalId + r.revisionKey), ['2611.10001v2']);
  assert.equal(result.coverage.find(row => row.source === 'paper-updates')?.status, 'complete');
});

test('an empty RSS feed retries category discovery and a restored feed adds only the missing paper', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(window.until) + 40 * 60_000 });
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const sources = paperSources();
  let round = 0;
  const queries: URL[] = [];
  const metadata: string[] = [];
  const read = async (raw: string) => {
    const url = new URL(raw);
    if (url.hostname === 'rss.arxiv.org') return rss(round === 2 ? ['2611.10001v2', '2612.12346v1'] : []);
    if (url.hostname === 'arxiv.org' && url.pathname === '/search/advanced') return '<h1>No results</h1>';
    if (url.searchParams.has('id_list')) {
      const ids = url.searchParams.get('id_list')!.split(',') as Id[];
      metadata.push(...ids);
      return atom(ids);
    }
    queries.push(url);
    return atom(round === 0 ? ['2612.12345v1'] : ['2612.12345v1', '2611.10001v2']);
  };
  const state = recoveryState(db);
  const first = await scanDaily(sources, window, 1, read, state);
  finishCollection(db, window.issue, sources, first, state);
  assert.deepEqual(first.records, []);
  assert.equal(queries.length, 1);
  const query = queries[0];
  assert.equal(query.origin + query.pathname, 'https://export.arxiv.org/api/query');
  assert.equal(query.searchParams.get('sortBy'), 'lastUpdatedDate');
  assert.equal(query.searchParams.get('sortOrder'), 'descending');
  const search = query.searchParams.get('search_query')!;
  assert.deepEqual(search.match(/cat:[\w.]+/g)?.sort(), ['cat:cs.DC', 'cat:cs.PL']);
  assert(search.includes(' OR ') && !search.includes('submittedDate'));

  const notifications: string[] = [];
  async function retry() {
    round++;
    const due = db.prepare("SELECT due FROM collection_retry WHERE source='papers'").get()?.due;
    assert(typeof due === 'number' && due > Date.now());
    t.mock.timers.tick(due - Date.now());
    await retryDue(db, () => sources, read, undefined, issue => notifications.push(issue));
    const records: SourceRecord[] = [];
    appendSupplements(db, window.issue, sources, { records, coverage: [] }, true);
    return records;
  }

  const recovered = await retry();
  assert.equal(queries.length, 2, 'an initially successful API response must not mask later indexing');
  assert.deepEqual(recovered.map(r => r.externalId + r.revisionKey), ['2611.10001v2']);
  assert.deepEqual(recovered[0].submitted, { precision: 'instant', utc: '2026-12-22T20:00:00.000Z' });
  assert.equal(recordSection(recovered[0], window), 'recent');
  assert.deepEqual(metadata, [], 'the category page supplies complete metadata for the matching revision');
  assert.deepEqual(notifications, [window.issue]);
  acknowledgeSupplements(db, window.issue, recovered.map(recordId), true);

  const restored = await retry();
  assert.equal(queries.length, 2, 'healthy RSS does not start another category search');
  assert.deepEqual(restored.map(r => r.externalId + r.revisionKey), ['2612.12346v1']);
  assert.equal(recordSection(restored[0], window), 'new');
  assert.deepEqual(notifications, [window.issue, window.issue]);
  assert.equal(db.prepare('SELECT count(*) n FROM collection_retry').get()?.n, 0);
});
