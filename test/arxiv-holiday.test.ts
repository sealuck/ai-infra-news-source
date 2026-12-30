import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { finishCollection, recoveryState, retryDue, retryNotice } from '../src/app/collection-retry.js';
import { loadPaperInterests } from '../src/app/paper-interests.js';
import { SourceHttpError } from '../src/collectors/arxiv.js';
import { expectedArxivRssDates } from '../src/collectors/arxiv-schedule.js';
import { scanDaily, type Sources } from '../src/collectors/daily.js';
import { issueWindow } from '../src/core/time.js';
import { openDatabase } from '../src/db/connection.js';

test('arXiv holiday closures affect the next scheduled RSS batch, including across years', () => {
  // November editions still closed at 09:00 Beijing, before Eastern midnight.
  assert.deepEqual(expectedArxivRssDates(issueWindow('2026-11-27')), ['2026-11-26']);
  assert.deepEqual(expectedArxivRssDates(issueWindow('2026-12-01')), ['2026-11-30']);
  for (const issue of ['2026-12-25', '2026-12-29', '2027-01-05', '2027-07-05']) {
    assert.deepEqual(expectedArxivRssDates(issueWindow(issue)), [issue]);
  }
  for (const issue of ['2026-11-13', '2026-11-28', '2026-12-28', '2027-01-04', '2027-07-06', '2028-01-03']) {
    assert.deepEqual(expectedArxivRssDates(issueWindow(issue)), [], issue);
  }
  assert.deepEqual(expectedArxivRssDates({
    from: issueWindow('2026-12-25').from, until: issueWindow('2026-12-29').until,
  }), ['2026-12-25', '2026-12-29']);
});

function fixture(t: TestContext, issue: string, rateLimited = false) {
  const window = issueWindow(issue);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(window.until) + 40 * 60_000 });
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const interests = loadPaperInterests();
  interests.enabled = interests.channels.topics.enabled = true;
  interests.channels.authors.enabled = interests.channels.links.enabled = false;
  interests.retrieval.requestIntervalMs = 0;
  interests.retrieval.lookbackDays = 3;
  interests.topics = [{ id: 'compiler/mlir', enabled: true, terms: ['MLIR'] }];
  const sources: Sources = {
    accounts: [], feeds: [], mirrors: [], repositories: [], paperAuthors: [], categories: [],
    paperCategories: ['cs.PL', 'cs.DC'], paperTracking: { interests, authors: [], linkScopes: [] },
  };
  const requests: URL[] = [];
  const read = async (raw: string) => {
    const url = new URL(raw);
    requests.push(url);
    if (url.hostname === 'rss.arxiv.org') return '<rss><channel><pubDate>' + window.until + '</pubDate></channel></rss>';
    if (url.searchParams.get('sortBy') === 'lastUpdatedDate') {
      return '<feed><opensearch:totalResults>0</opensearch:totalResults></feed>';
    }
    if (url.hostname === 'arxiv.org' && url.pathname === '/search/advanced') {
      if (rateLimited) {
        rateLimited = false;
        throw new SourceHttpError(429, raw, '3600');
      }
      return '<h1>No results</h1>';
    }
    throw Error('Unexpected request ' + raw);
  };
  const state = recoveryState(db);
  const scan = () => scanDaily(sources, window, 50, read, state);
  const retry = async () => {
    const due = db.prepare("SELECT due FROM collection_retry WHERE source='papers' AND issue=?").get(issue)?.due;
    assert(typeof due === 'number' && due > Date.now());
    t.mock.timers.tick(due - Date.now());
    await retryDue(db, () => sources, read);
  };
  return { db, state, sources, scan, retry, requests };
}

test('a holiday keeps the configured keyword lookback without a missing RSS warning, scan or retry', async t => {
  const issue = '2026-12-28';
  const { db, state, sources, scan, requests } = fixture(t, issue);
  const result = await scan();
  assert.deepEqual(requests.map(url => url.pathname), ['/search/advanced']);
  assert.equal(requests[0].searchParams.get('date-from_date'), '2026-12-25');
  assert.equal(requests[0].searchParams.get('date-to_date'), issue);
  assert.equal(requests[0].searchParams.get('terms-0-term'), '"MLIR"');
  const rss = result.coverage.find(row => row.source === 'paper-rss');
  assert.equal(rss?.status, 'complete');
  assert.match(rss?.note ?? '', /假期/);
  assert(!result.coverage.some(row => row.source === 'paper-updates'));
  assert.deepEqual(state.pending, []);
  finishCollection(db, issue, sources, result, state);
  assert.equal(retryNotice(db), '');
});

test('a genuine holiday search failure waits out the rate limit and retries the search', async t => {
  const issue = '2027-01-04';
  const { db, state, sources, scan, retry, requests } = fixture(t, issue, true);
  const result = await scan();
  finishCollection(db, issue, sources, result, state);
  assert.equal(state.pending.length, 1);
  assert.equal(state.pending[0].due, Date.now() + 3_600_000);
  assert.doesNotMatch(retryNotice(db), /论文检索 1 项/);
  await retry();
  assert.deepEqual(requests.map(url => url.pathname), ['/search/advanced', '/search/advanced']);
  assert.equal(retryNotice(db), '');
});

test('a legacy holiday retry with no unfinished search pages clears after a successful search', async t => {
  const issue = '2026-12-28';
  const { db, state, sources, scan, retry, requests } = fixture(t, issue);
  const result = await scan();
  // Older versions scheduled this job solely because the RSS feed was empty.
  state.paperSearchPages = {};
  delete state.paperProgress;
  state.pending.push({ source: 'papers', scope: 'discovery', due: Date.now() + 300_000, pages: {} });
  finishCollection(db, issue, sources, result, state);
  await retry();
  assert.deepEqual(requests.map(url => url.pathname), ['/search/advanced', '/search/advanced']);
  assert.equal(retryNotice(db), '');
});

test('an empty feed on the first publication day after a holiday still needs category fallback and a retry', async t => {
  const issue = '2026-12-29';
  const { db, state, sources, scan, requests } = fixture(t, issue);
  const result = await scan();
  assert(requests.some(url => url.hostname === 'rss.arxiv.org'));
  assert(requests.some(url => url.searchParams.get('sortBy') === 'lastUpdatedDate'));
  assert.equal(result.coverage.find(row => row.source === 'paper-updates')?.status, 'complete');
  finishCollection(db, issue, sources, result, state);
  assert.match(retryNotice(db), /论文检索/);
});
