import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanDaily, type Sources } from '../src/collectors/daily.js';
import { SourceHttpError } from '../src/collectors/arxiv.js';
import { openDatabase } from '../src/db/connection.js';
import { finishCollection, retryDue, recoveryState, retryNotice } from '../src/app/collection-retry.js';
import { createDailyManifest, publishDaily, recoverDaily, reviewDaily } from '../src/app/daily.js';
import { getReport } from '../src/app/queries.js';
import { loadPaperInterests } from '../src/app/paper-interests.js';
import { issueWindow } from '../src/core/time.js';
import { createReviewServer } from '../src/web/server.js';
import { once } from 'node:events';

const original = issueWindow('2026-12-18');
const next = issueWindow('2026-12-19');
const empty: Sources = { repositories: [], accounts: [], feeds: [], paperAuthors: [], categories: [], mirrors: [] };
const blog = { name: 'Technical Blog', url: 'https://blog.example.org/feed' };

test('a failed X parent retry never reintroduces the reply on its own, and success keeps both records', async t => {
  const sources={...empty,accounts:['reader']};
  const start=Date.parse(original.from);
  const id=(n:number)=>((BigInt(start+n*1000)-1288834974657n)<<22n).toString();
  const parent='https://x.com/researcher/status/'+id(-1);
  for (const recovered of [false,true]) {
    const db=openDatabase(':memory:');
    t.after(()=>db.close());
    const state=recoveryState(db);
    const batch=await scanDaily(sources,original,1,async url=>{
      if(url.includes('/profile/')) return JSON.stringify({code:200,results:[{id:id(1),created_timestamp:start/1000+1,
        text:'Congrats!',author:{screen_name:'reader'},replying_to:{url:parent}}]});
      throw new SourceHttpError(404,url);
    },state);
    finishCollection(db,original.issue,sources,batch,state);
    const notifications:string[]=[];
    for(let attempt=1;attempt<=3;attempt++) {
      assert.equal(db.prepare('UPDATE collection_retry SET due=0').run().changes,1);
      await retryDue(db,()=>sources,async url=>{
        assert(!url.includes('/profile/'));
        if(recovered && attempt===3 && url.includes('/oembed?')) return JSON.stringify({
          url:parent,author_url:'https://x.com/researcher',html:'<blockquote><p>GPU scheduler design</p></blockquote>'});
        throw new SourceHttpError(404,url);
      },undefined,issue=>notifications.push(issue));
      assert.equal(db.prepare('SELECT count(*) n FROM collection_supplement').get()?.n,recovered && attempt===3?2:0);
      assert.deepEqual(notifications,recovered && attempt===3?[original.issue]:[]);
    }
    assert.equal(db.prepare('SELECT count(*) n FROM collection_retry').get()?.n,0);
  }
});

test('same-day recovery requires a zero-selection review and consumes only reviewed records on commit', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const sources = { ...empty, feeds: [blog] };
  const first = createDailyManifest(original, await scanDaily(empty, original, 1));
  const evidence = createDailyManifest(original, await scanDaily(sources, original, 1, async () => feed));
  const { alias, record } = evidence.collection.records[0];
  const insert = db.prepare('INSERT INTO collection_supplement VALUES (?,?,?)');
  insert.run(alias, original.issue, JSON.stringify(record));
  assert.equal(recoverDaily(db, first, sources).status, 'not-reviewed');
  publishDaily(db, first, { schemaVersion: 2, manifestHash: first.manifestHash, entries: [] });
  assert.equal(recoverDaily(db, first, empty).status, 'no-new-evidence');
  const result = recoverDaily(db, first, sources);
  assert(result.status === 'ready');
  assert.equal(result.added, 1);
  assert.equal(first.collection.records.length, 0);
  const manifest = result.manifest;
  const assessment = { schemaVersion: 2, manifestHash: manifest.manifestHash, entries: [
    { primary: alias, eventKind: 'technical_update', topicId: 'compiler', title: '编译器支持 GPU 代码生成',
      reasonToRead: '新增编译路径', summary: { digest: '新增 GPU 编译路径。' } },
  ] };
  assert.throws(() => publishDaily(db, manifest, { ...assessment, manifestHash: 'stale' }));
  assert.equal(recoverDaily(db, first, sources).status, 'ready');
  const late = { ...record, externalId: 'later', url: 'https://blog.example.org/later' };
  const later = createDailyManifest(original, { coverage: [], records: [late] }).collection.records[0];
  insert.run(later.alias, original.issue, JSON.stringify(late));
  const concurrent = recoverDaily(db, first, sources);
  assert(concurrent.status === 'ready');
  assert.equal(publishDaily(db, manifest, assessment).linked, 1);
  assert.equal(getReport(db, original.issue).items[0].section, 'new');
  assert.equal(recoverDaily(db, first, sources).status, 'published');
  assert.throws(() => publishDaily(db, concurrent.manifest, { ...assessment, manifestHash: concurrent.manifest.manifestHash }), /已发布/);
  const tomorrow = await scanDaily(empty, next, 1);
  finishCollection(db, next.issue, sources, tomorrow, recoveryState(db));
  assert.deepEqual(tomorrow.records.map(r => r.externalId), ['later']);
});
const feed = '<rss><item><pubDate>' + original.from + '</pubDate><title>Compiler adds GPU code generation</title>'
  + '<link>https://blog.example.org/article</link></item><item><pubDate>2025-01-01T00:00:00Z</pubDate></item></rss>';

test('all daily channels defer quota waits while healthy sources finish; each cooldown is independent', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(original.until) });
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const interests = loadPaperInterests();
  interests.retrieval.requestIntervalMs = 0;
  interests.channels.topics.enabled = false;
  interests.channels.links.enabled = false;
  const sources: Sources = { ...empty, feeds: [blog, { name: 'Other', url: 'https://other.example.org/feed' }],
    releaseRepositories: ['example/compiler'], accounts: ['researcher'],
    gitcodeRepositories: [{ repository: 'https://gitcode.com/org/demo', trackPullRequests: false }],
    paperCategories: ['cs.PL'], paperTracking: { interests, authors: ['Niansong Zhang'], linkScopes: [],
      authorProfiles: [{ name: 'Niansong Zhang', aliases: [], openAlexId: 'A123' }] } };
  const state = recoveryState(db);
  const hosts: string[] = [];
  const result = await scanDaily(sources, original, 1, async url => {
    const host = new URL(url).hostname;
    hosts.push(host);
    if (url === blog.url) return feed;
    if (host === 'export.arxiv.org') return '<feed><opensearch:totalResults>0</opensearch:totalResults></feed>';
    throw new SourceHttpError(429, url, host === 'api.gitcode.com' ? '120' : '3600');
  }, state);
  assert.deepEqual(result.records.map(r => r.scope), [blog.name]);
  assert(hosts.includes('export.arxiv.org'), 'RSS and OpenAlex limits must not disable the arXiv author API');
  assert.deepEqual([...state.cooldowns.keys()].sort(), ['api.fxtwitter.com','api.gitcode.com','api.github.com',
    'api.openalex.org','other.example.org','rss.arxiv.org']);
  const message = finishCollection(db, original.issue, sources, result, state);
  for (const source of ['GitHub', 'GitCode', 'X', '论文', '官方博客']) assert(message.includes(source));
  t.mock.timers.tick(120_000);
  const retried: string[] = [];
  await retryDue(db, () => sources, async url => { retried.push(new URL(url).hostname); return '[]'; });
  assert.deepEqual(retried, ['api.gitcode.com']);
  assert(!retryNotice(db).includes('GitCode'));
  assert(retryNotice(db).includes('GitHub'));
});

test('a slow feed does not hold up the next feed when another slot is available', async () => {
  const feeds = Array.from({length: 5}, (_, i) => ({ name: 'Blog ' + i, url: 'https://blog' + i + '.example.org/feed' }));
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  const calls: string[] = [];
  const batch = scanDaily({ ...empty, feeds }, original, 1, async url => {
    calls.push(url);
    if (url === feeds[0].url) await slow;
    return feed;
  });
  await new Promise(resolve => setImmediate(resolve));
  release();
  assert(calls.includes(feeds[4].url));
  assert.equal((await batch).records.length, 5);
});

test('each retry signals committed new records without waiting for a slow source', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const sources = { ...empty, feeds: [blog, { name: 'Slow', url: 'https://slow.example.org/feed' }] };
  const queue = async () => {
    const state = recoveryState(db);
    const blocked = await scanDaily(sources, original, 1, async url => { throw new SourceHttpError(429, url, '60'); }, state);
    finishCollection(db, original.issue, sources, blocked, state);
    assert.equal(db.prepare('UPDATE collection_retry SET due=0').run().changes,2);
    db.exec('DELETE FROM collection_cooldown');
  };
  const notices: unknown[] = [];
  const notify = (issue: string) => {
    notices.push([issue, db.isTransaction, db.prepare('SELECT count(*) n FROM collection_supplement').get()?.n]);
    throw Error('reviewer unavailable');
  };
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  const transport = async (url:string) => {
    if (url === blog.url) return feed;
    await slow;
    return '<rss><item><pubDate>2025-01-01T00:00:00Z</pubDate></item></rss>';
  };
  await queue();
  const run = retryDue(db, () => sources, transport, undefined, notify);
  await new Promise(resolve => setImmediate(resolve));
  release();
  assert.deepEqual(notices, [[original.issue,false,1]]);
  await run;
  assert.equal(retryNotice(db),'');
  await queue();
  await retryDue(db, () => sources, transport, undefined, notify);
  assert.deepEqual(notices, [[original.issue,false,1]]);
  assert.equal(db.prepare('SELECT count(*) n FROM collection_supplement').get()?.n,1);
});

test('feed retry survives restart, respects another limit and publishes once as a subsequent supplement', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(original.until) });
  const temp = mkdtempDisposableSync(join(tmpdir(), 'news-retry-'));
  t.after(() => temp.remove());
  const path = join(temp.path, 'test.sqlite');
  const sources = { ...empty, feeds: [blog] };
  const first = openDatabase(path);
  const state = recoveryState(first);
  const blocked = async (url: string) => { throw new SourceHttpError(429, url, '60'); };
  const today = await scanDaily(sources, original, 1, blocked, state);
  finishCollection(first, original.issue, sources, today, state);
  first.close();
  const db = openDatabase(path);
  try {
    t.mock.timers.tick(60_000);
    await retryDue(db, () => sources, blocked);
    assert.match(retryNotice(db), /自动重试/);
    let calls = 0;
    const ok = async () => { calls++; return feed; };
    t.mock.timers.tick(119_999);
    await retryDue(db, () => sources, ok);
    assert.equal(calls, 0);
    t.mock.timers.tick(1);
    await Promise.all([retryDue(db, () => sources, ok), retryDue(db, () => sources, ok)]);
    assert.equal(calls, 1);
    assert.equal(retryNotice(db), '');
    async function collect(issue: string) {
      const batch = await scanDaily(empty, issueWindow(issue), 1);
      finishCollection(db, issue, sources, batch, recoveryState(db));
      return createDailyManifest(issueWindow(issue), batch);
    }
    assert.equal((await collect(original.issue)).collection.records.length, 0);
    const manifest = await collect(next.issue);
    assert.equal(manifest.collection.records.length, 1);
    const review = reviewDaily(manifest, null);
    const item = review.sources['official-feed'].candidates[0];
    const entry = { primary: item.alias, eventKind: 'technical_update', topicId: 'compiler',
      title: '编译器支持 GPU 代码生成', reasonToRead: '新增编译路径', summary: { digest: '新增 GPU 编译路径。' } };
    const assessment = { schemaVersion: 2, manifestHash: manifest.manifestHash, entries: [entry] };
    assert.throws(() => publishDaily(db, manifest, { ...assessment, manifestHash: 'stale' }));
    assert.equal((await collect(next.issue)).collection.records.length, 1);
    assert.equal(publishDaily(db, manifest, assessment).linked, 1);
    assert.equal(getReport(db, next.issue).items[0].section, 'recent');
    assert.equal((await collect('2026-12-20')).collection.records.length, 0);
  } finally { db.close(); }
});

test('changing a repository to release-only before retry cancels the PR job; notice is local only', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const state = recoveryState(db);
  const sources = { ...empty, repositories: ['llvm/llvm-project'] };
  const batch = await scanDaily(sources, original, 1, async url => { throw new SourceHttpError(429, url, '300'); }, state);
  finishCollection(db, original.issue, sources, batch, state);
  for (const readOnly of [false, true]) {
    const server = createReviewServer(db, 0, {readOnly, enrichWatchAuthors: false});
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      assert(address && typeof address === 'object');
      const html = await (await fetch('http://127.0.0.1:' + address.port + '/inbox')).text();
      assert.equal(html.includes('自动重试'), !readOnly);
    } finally { server.close(); await once(server,'close'); }
  }
  db.exec('UPDATE collection_retry SET due=0; DELETE FROM collection_cooldown');
  let calls = 0;
  await retryDue(db, () => ({ ...empty, releaseRepositories: sources.repositories }), async () => { calls++; return '[]'; });
  assert.equal(calls, 0);
  assert.equal(retryNotice(db), '');
});
