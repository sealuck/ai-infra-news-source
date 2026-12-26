// Run against an extracted ZIP. All state, including the Git remote, is disposable.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempDisposableSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

const cwd = resolve(process.argv[2]);
const read = path => readFileSync(path, 'utf8');
const version = JSON.parse(read(join(cwd, 'workbench-release.json'))).version;
const load = file => import(pathToFileURL(join(cwd, file)).href);
const { openDatabase } = await load('dist/src/db/connection.js');
const { issueWindow } = await load('dist/src/core/time.js');
const { writeJsonFile } = await load('dist/src/core/json.js');
const { configuredSources, createDailyManifest, readManifest } = await load('dist/src/app/daily.js');
const { scanDaily } = await load('dist/src/collectors/daily.js');
const { recoveryState, retryDue, finishCollection, retryNotice } = await load('dist/src/app/collection-retry.js');
const { SourceHttpError } = await load('dist/src/collectors/arxiv.js');
const { dailyTick } = await load('dist/src/app/daily-schedule.js');
const { publishReader, currentCards, matchesEdition } = await load('scripts/publish-pages.mjs');
const node = (...args) => execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', ...args],
  { cwd, encoding: 'utf8', windowsHide: true });
using tmp = mkdtempDisposableSync(join(tmpdir(), 'workbench verify '));
const dbFile = join(tmp.path, 'fresh.sqlite');
const setup = (...args) => node('scripts/daily-setup.mjs', '--db', dbFile, ...args);
const issue = '2026-12-18', window = issueWindow(issue);
const settings = () => JSON.parse(read(dbFile + '.schedule.json'));
const at = time => new Date(issue + 'T' + time + ':00+08:00');
setup('local');
assert.deepEqual(settings(), {enabled:true});
setup('pages', 'example', issue);
assert.equal(settings().pages.owner, 'example');
assert.equal(settings().pages.archives, false);
node('dist/src/bin/news.js', 'init', '--db', dbFile);
let db = openDatabase(dbFile);
const sources = { repositories:[], feeds:configuredSources(db).feeds.slice(0,1), accounts:[], paperAuthors:[], categories:[], mirrors:[] };
const state = recoveryState(db);
const batch = await scanDaily(sources, window, 1, async url => { throw new SourceHttpError(429,url,'60'); },state);
assert(finishCollection(db,issue,sources,batch,state));
const first = createDailyManifest(window,batch);
const remote = join(tmp.path,'remote.git');
const git = (...args) => execFileSync('git',args,{cwd:tmp.path, encoding:'utf8', windowsHide:true}).trim();
git('init','-q','-b','main');
mkdirSync(join(tmp.path,'.github/workflows'),{recursive:true});
copyFileSync(join(cwd,'examples/pages.yml'),join(tmp.path,'.github/workflows/pages.yml'));
git('add','.github/workflows/pages.yml');
git('-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','Pages workflow');
git('clone','-q','--bare','.',remote);
const remoteRead = path => git('--git-dir='+remote,'show','main:reader/'+(path==='inbox/' ? 'inbox/index.html' : path));
let syncs = 0;
const tick = time => dailyTick(db,dbFile+'.editions',at(time),settings(),{
  async collect(_,path) { writeJsonFile(path,first); },
  async assess(value) {
    const m = readManifest(value);
    return {schemaVersion:2,manifestHash:m.manifestHash,entries:m.recoveryOf ? [{
      primary:m.collection.records[0].alias,eventKind:'technical_update',topicId:'compiler',
      title:'编译器支持 GPU 代码生成',reasonToRead:'新增编译路径',summary:{digest:'新增 GPU 编译路径。'}
    }] : []};
  },
  async enrich() {},
  async sync(day, pages) {
    syncs++;
    const result = node('scripts/preview-pages.mjs','--build-only',pages.from,day,'--db',dbFile);
    const {output,current} = JSON.parse(result.trim().split('\n').at(-1));
    assert.equal(current,1);
    const local = path => read(join(output,path));
    const manifest = JSON.parse(local('data/current.json'));
    const cards = await currentCards(manifest,local);
    if (syncs === 1) assert.equal(await matchesEdition(manifest,cards,async () => {
      throw new SourceHttpError(404,'https://example.github.io/ai-infra-news/');
    }),false);
    await publishReader(output,remote,day,cards);
    assert(await matchesEdition(manifest,cards,remoteRead));
  },
});
try {
  assert.equal(await tick('13:40'),'no-edition');
  db.close();
  db = openDatabase(dbFile);
  assert(retryNotice(db));
  // Advance only this fixture's retry deadline. No external calls or model credits.
  db.exec('UPDATE collection_retry SET due=0; UPDATE collection_cooldown SET until_ms=0');
  await retryDue(db,()=>sources,async () => '<rss><item><pubDate>'+window.from+'</pubDate>'+
    '<title>Compiler adds GPU code generation</title><link>https://blog.example.org/article</link></item></rss>');
  assert.equal(retryNotice(db),'');
  assert.equal(await tick('13:42'),'synced');
  assert.equal(db.prepare('SELECT count(*) n FROM daily_report_item').get().n,1);
  assert.equal(await tick('13:43'),'synced');
  assert.equal(syncs,1);
  db.exec("UPDATE event_revision SET title='编译器支持新的 GPU 代码生成路径'");
  assert.equal(await tick('13:44'),'synced');
  assert.equal(syncs,2);
  assert(remoteRead('inbox/').includes('新的 GPU'));
  assert.equal(await tick('14:40'),'synced');
  assert.equal(await tick('17:40'),'synced');
  assert.equal(syncs,2);
  setup('off');
  assert.deepEqual(settings(),{enabled:false});
  console.log(version, 'OK: fresh DB, HTTP 429, restart, immediate recovery, review, first Git publish, same-day correction, daily dedup');
} finally { db.close(); }
