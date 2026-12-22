import assert from 'node:assert/strict';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { deflateSync, inflateSync } from 'node:zlib';
import { recoveryState, retryDue, finishCollection } from '../src/app/collection-retry.js';
import { loadPaperInterests } from '../src/app/paper-interests.js';
import { readHtml, SourceHttpError } from '../src/collectors/arxiv.js';
import { pacedArxiv } from '../src/collectors/arxiv-pacing.js';
import { scanDaily, type Sources } from '../src/collectors/daily.js';
import { githubBudget } from '../src/collectors/github-access.js';
import { issueWindow } from '../src/core/time.js';
import { hash } from '../src/core/json.js';
import { openDatabase } from '../src/db/connection.js';

const window = issueWindow('2026-12-22');
const empty: Sources = { feeds:[], accounts:[], categories:[], paperAuthors:[], repositories:[], mirrors:[] };
const rssUrl = 'https://rss.arxiv.org/rss/cs.PL';
const rss = (day: string, entries = '') => '<rss><channel><pubDate>' + day + 'T05:00:00Z</pubDate>' + entries + '</channel></rss>';
const item = '<item><guid>arXiv:2612.10001v1</guid><title>Botany</title><description>Abstract: Flowers.</description></item>';
const sources = () => {
  const interests = loadPaperInterests();
  interests.channels.authors.enabled = interests.channels.links.enabled = false;
  interests.retrieval.requestIntervalMs = 0;
  interests.topics = [];
  return {...empty,paperCategories:['cs.PL'],paperTracking:{interests,authors:[],linkScopes:[]}};
};

test('GitHub token is sent only to the intended API and authenticated redirects are refused',async t=>{
  const previous=process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN='test-quota-only';
  t.after(()=>{if (previous===undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN=previous;});
  const sent: string[]=[];
  t.mock.method(globalThis,'fetch',async (url:string,options:RequestInit)=>{
    const auth=new Headers(options.headers).get('authorization');
    if (auth) {
      assert.equal(auth,'Bearer test-quota-only');
      assert.equal(options.redirect,'error');
      sent.push(url);
    }
    return Response.json({});
  });
  const quota='https://api.github.com/rate_limit', release='https://api.github.com/repos/example/compiler/releases';
  for (const url of [quota,release,'https://api.github.com.example.org/rate_limit','https://github.com/example/compiler']) {
    await readHtml(url);
  }
  assert.deepEqual(sent,[quota,release]);
});

test('empty or outdated RSS is never pinned in a retry checkpoint, even when dated search succeeds', async t => {
  t.mock.timers.enable({apis:['Date'],now:Date.parse(window.until)});
  const db=openDatabase(':memory:');
  t.after(()=>db.close());
  const current=sources();
  for (const [reply,reason] of [[rss(window.issue),'空列表'],[rss('2026-12-21',item),'不属于当期']]) {
    const state=recoveryState(db);
    const batch=await scanDaily(current,window,1,async()=>reply,state);
    assert(batch.coverage.some(c=>c.error?.includes(reason)));
    finishCollection(db,window.issue,current,batch,state);
    const job=db.prepare('SELECT checkpoint FROM collection_retry').get();
    assert(job);
    assert.deepEqual(JSON.parse(inflateSync(job.checkpoint as Uint8Array).toString()).pages,{});
    // Simulate an interrupted job saved before this fix.
    const checkpoint=deflateSync(JSON.stringify({pages:{[hash(rssUrl)]:reply}}));
    db.prepare('UPDATE collection_retry SET checkpoint=?').run(checkpoint);
    t.mock.timers.tick(300_000);
    const calls:string[]=[];
    await retryDue(db,()=>current,async url=>{calls.push(url);return rss(window.issue,item);});
    assert.deepEqual(calls,[rssUrl]);
    assert.equal(db.prepare('SELECT 1 FROM collection_retry').get(),undefined);
  }
});

test('GitHub preflight reserves concurrent requests once and separates search from core', async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse(window.until)});
  let calls=0;
  const reserve=githubBudget(async url=>{
    calls++;
    assert.equal(url,'https://api.github.com/rate_limit');
    const reset=Date.now()/1000+3600;
    return JSON.stringify({resources:{core:{remaining:1,reset},search:{remaining:2,reset}}});
  });
  const reset=Date.now()+3601000;
  assert.deepEqual(await Promise.all([reserve('core'),reserve('core'),reserve('search')]),[undefined,reset,undefined]);
  assert.equal(calls,1);
  t.mock.timers.tick(3601000);
  assert.equal(await reserve('core'),undefined);
  assert.equal(calls,2);
});

test('rate checks distinguish a quota response from a network failure',async()=>{
  const blocked=githubBudget(async url=>{throw new SourceHttpError(403,url,'120',undefined,true);});
  assert((await blocked('core'))! > Date.now()+110_000);
  assert.equal(await blocked('search'),undefined);
  const offline=githubBudget(async()=>{throw new TypeError('offline');});
  assert.equal(await offline('core'),undefined);
});

test('GitHub cooling down records skipped attempts separately and does not send requests', async t=>{
  const db=openDatabase(':memory:');
  t.after(()=>db.close());
  const state=recoveryState(db);
  const current={...empty,releaseRepositories:Array.from({length:10},(_,i)=>'org/repo'+i)};
  const result=await scanDaily(current,window,1,async url=>{throw new SourceHttpError(429,url,'300');},state);
  const sent=result.metrics.requests['api.github.com'];
  assert(sent>0 && sent<10);
  const notice=finishCollection(db,window.issue,current,result,state);
  assert(notice.includes(sent+' 项收到限流响应'));
  assert(notice.includes((10-sent)+' 项因限流暂停请求'));
  assert.equal(db.prepare('SELECT count(*) n FROM collection_retry').get()?.n,10);
});

test('arXiv API and RSS serialize across independent connections, including after a failed request', async t=>{
  const tmp=mkdtempDisposableSync(join(tmpdir(),'arxiv-time-'));
  t.after(()=>tmp.remove());
  const file=join(tmp.path,'pacing.sqlite');
  const signal=AbortSignal.timeout(8000);
  const start=Date.now();
  const first=pacedArxiv(async()=>{throw Error('unavailable');},signal,file);
  const next=pacedArxiv(async()=>Date.now(),signal,file);
  await assert.rejects(first,/unavailable/);
  assert((await next)-start>=3000);
});
