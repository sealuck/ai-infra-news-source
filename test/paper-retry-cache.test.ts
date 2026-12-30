import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SourceHttpError } from '../src/collectors/arxiv.js';
import { dailyRequests, type Recovery } from '../src/collectors/daily-requests.js';
import { hash } from '../src/core/json.js';
import { issueWindow } from '../src/core/time.js';

const window = issueWindow('2026-12-29');
const rss = 'https://rss.arxiv.org/rss/cs.PL';
const feed = (title: string) => '<rss><channel><pubDate>' + window.until + '</pubDate><item>'
  + '<guid>arXiv:2612.12345v1</guid><title>' + title + '</title><description>Abstract: GPU.</description></item></channel></rss>';
const recovery = (pages: Record<string, string> = {}): Recovery => ({ pages, pending: [], cooldowns: new Map() });

test('paper retries refresh old discovery pages and discard raw checkpoint data, even after HTTP 200', async t => {
  t.mock.timers.enable({apis:['Date'], now: Date.parse(window.until)});
  const urls = [
    rss,
    'https://arxiv.org/search/?query=compiler',
    'https://arxiv.org/search/advanced?advanced=&terms-0-field=all&terms-0-term=compiler',
    'https://export.arxiv.org/api/query?search_query=kernel',
    'https://export.arxiv.org/api/query?search_query=cat:cs.PL&sortBy=lastUpdatedDate',
    'https://api.openalex.org/works?filter=author.id:A123',
    'https://example.org/papers',
    'https://export.arxiv.org/api/query?id_list=2612.12345,2612.23456v2',
    'https://arxiv.org/abs/2612.12345',
  ];
  const empty = '<feed><opensearch:totalResults>0</opensearch:totalResults></feed>';
  const old = Object.fromEntries(urls.map(url => [hash(url), url === rss ? feed('old') : empty]));
  old[hash('https://example.org/retired')] = 'unused old page';
  const state = recovery(old);
  const sent: string[] = [];
  const requests = dailyRequests(async url => {
    sent.push(url);
    return url === rss ? feed('new') : 'new result';
  }, state, new AbortController().signal, window);
  await requests.run('papers','discovery',async () => {
    for (const url of urls) {
      const read = url.includes('id_list') || url.includes('/abs/') ? requests.readPaperMetadata : requests.read;
      assert.equal(await read(url), url === rss ? feed('new') : 'new result');
    }
    // A small feed can parse correctly yet still be incomplete.
    requests.deferPapers();
  }, () => false);
  assert.deepEqual(sent, urls);
  assert.deepEqual(state.pending, [{source:'papers',scope:'discovery',due:Date.now()+300_000,pages:{}}]);
});

test('paper deferral respects rate limits and expires after the next issue', async t => {
  t.mock.timers.enable({apis:['Date'], now:Date.parse(window.until)});
  const state = recovery();
  const requests = dailyRequests(async url => {
    throw new SourceHttpError(429,url,'3600');
  }, state, new AbortController().signal, window);
  await requests.run('papers','discovery',async () => {
    await assert.rejects(requests.read(rss), SourceHttpError);
    requests.deferPapers();
  }, () => false);
  assert.equal(state.pending.shift()?.due,Date.now()+3_600_000);
  t.mock.timers.tick(86_400_000);
  await requests.run('papers','discovery',async () => requests.deferPapers(), () => false);
  assert.equal(state.pending.length, 0);
});

test('non-paper retries retain successful pages and ignore paper deferrals', async () => {
  const first = 'https://api.github.com/repos/org/project/releases?page=1';
  const second = 'https://api.github.com/repos/org/project/releases?page=2';
  const state = recovery({[hash(first)]:'first'});
  const requests = dailyRequests(async url => {
    if (url === second) throw new SourceHttpError(429,url,'120');
    throw Error('unexpected request');
  }, state, new AbortController().signal, window);
  await requests.run('github-release','org/project',async () => {
    assert.equal(await requests.read(first),'first');
    requests.deferPapers();
    await assert.rejects(requests.read(second),SourceHttpError);
  }, () => false);
  assert.deepEqual(state.pending[0].pages,{[hash(first)]:'first'});
  assert.equal(requests.requests['api.github.com'],1);
});
