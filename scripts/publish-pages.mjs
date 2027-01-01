import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify, isDeepStrictEqual } from 'node:util';
import { cp, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { resolve, join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { publicGitHub } from '../dist/src/collectors/public-github.js';
import { SourceHttpError } from '../dist/src/collectors/arxiv.js';
import { dateOnly } from '../dist/src/core/time.js';
import { root } from '../dist/src/db/connection.js';

const exec = promisify(execFile);
const localReader = directory => path => readFile(join(directory,path),'utf8');

// A transient read failure after deployment should retry only that file.
// Preserve HTTP errors such as a missing first edition or a rate limit.
export async function readPublishedFile(url, load = publicGitHub) {
  const signal = AbortSignal.timeout(30_000);
  for (let attempt = 0; ; attempt++) {
    try {
      return await load(url + '?verify=' + Date.now(), signal);
    } catch (error) {
      if (signal.aborted || attempt >= 2 || (error instanceof SourceHttpError &&
        (error.status < 500 || error.retryAfterMs !== undefined))) throw error;
      await delay(300 * (attempt + 1), undefined, { signal });
    }
  }
}

export async function currentCards(manifest, load) {
  const { records, pageSize } = manifest;
  assert(records.length && Number.isSafeInteger(pageSize) && pageSize > 0);
  const cards = [];
  for (let i=0; i<records.length; i+=pageSize) {
    const chunk = i/pageSize;
    const page = JSON.parse(await load('data/current-'+chunk+'.json'));
    assert(Array.isArray(page) && page.length === Math.min(pageSize, records.length-i));
    for (const [index, card] of page.entries()) {
      const row = records[i+index];
      assert(row.chunk === chunk && row.index === index && typeof card === 'string' && card.length);
      cards.push(card);
    }
  }
  return cards;
}

export async function matchesEdition(expected, cards, load) {
  let current;
  try { current = JSON.parse(await load('data/current.json')); }
  catch (error) {
    if (error instanceof SourceHttpError && error.status === 404) return false;
    throw error;
  }
  if (dateOnly(current.through) > expected.through) return true;
  if (!isDeepStrictEqual(current,expected)) return false;
  const actual = await currentCards(current,load);
  if (!isDeepStrictEqual(actual,cards)) return false;
  const inbox = await load('inbox/');
  const displayed = inbox.match(/<article\b[^>]*\bdata-review-row[^>]*>[\s\S]*?<\/article>/g) ?? [];
  return isDeepStrictEqual(displayed, cards);
}

export async function canPublish(previous, issue, cards, load) {
  if (dateOnly(previous.through) !== issue) return previous.through < issue;
  // A stale workstation must not drop another publisher's same-day additions.
  const revision = card => card.match(/\bid="review-([^"]+)"/)?.[1];
  const ids = new Set(cards.map(revision));
  const prior = await currentCards(previous,load);
  assert(!ids.has(undefined) && ids.size===cards.length && prior.every(card=>ids.has(revision(card))),
    '远端同一期包含本地缺失的条目，已停止覆盖');
  return true;
}

async function main() {
  const [db,issue,raw] = process.argv.slice(2);
  const config = JSON.parse(raw);
  assert(/^[a-z\d][a-z\d-]{0,38}$/i.test(config.owner) && dateOnly(config.from) <= dateOnly(issue));
  const base = 'https://' + config.owner.toLowerCase() + '.github.io/ai-infra-news/';
  const origin = 'https://github.com/' + config.owner + '/ai-infra-news.git';
  const read = async f => JSON.parse(await readFile(f,'utf8'));
  const online = path => readPublishedFile(base + path);
  const args = ['scripts/preview-pages.mjs','--build-only',config.from,issue,'--db',resolve(db)];
  if (config.archives === true) args.push('--include-archives');
  if (config.labels === true) args.push('--include-labels');
  const {stdout} = await exec(process.execPath,args,{cwd:root,windowsHide:true,timeout:180000});
  const {output,current} = JSON.parse(stdout.trim().split('\n').at(-1));
  assert(relative(join(root,'var'),output).match(/^pages-preview-[\w-]+$/));
  const manifest = await read(join(output,'data/current.json'));
  assert(current > 0 && manifest.through === issue && manifest.records.length === current);
  const local = localReader(output);
  const cards = await currentCards(manifest,local);
  assert(await matchesEdition(manifest,cards,path=>local(path==='inbox/'?'inbox/index.html':path)),
    '本地公开版索引、卡片和当日资讯内容不一致');
  const check = () => matchesEdition(manifest,cards,online);
  if (await check()) return;
  for (const entry of await readdir(output,{recursive:true,withFileTypes:true})) {
    if (entry.isDirectory()) continue;
    const path = relative(output,join(entry.parentPath,entry.name)).replaceAll('\\','/');
    assert(entry.isFile() && !path.split('/').some(x=>x.startsWith('.')) &&
      (path.startsWith('assets/katex/') || /\.(html|css|js|json|webp|png|jpg|jpeg|avif)$/.test(path)), path);
  }
  await publishReader(output,origin,issue,cards);
  for (let n=0;n<12;n++) {
    await delay(12000);
    if (await check().catch(()=>false)) return;
  }
  throw Error('Pages has not yet served the expected edition');
}

// Windows can briefly retain handles after Git exits. Never mask a Git
// failure or skip the live edition check because cleanup was delayed.
export async function cleanupCheckout(temp, remove = rm, warn = console.warn) {
  try {
    await remove(temp,{recursive:true,force:true,maxRetries:5,retryDelay:250});
  } catch (error) {
    warn('临时发布目录清理失败',temp,error.message);
  }
}

export async function publishReader(output,origin,issue,cards) {
  // Publish only generated files from an isolated checkout. Never stage a user's
  // source tree or force push over newer data.
  const temp = await mkdtemp(join(tmpdir(),'ai-infra-pages-'));
  try {
    const git = async (...args) => (await exec('git',['-c','http.version=HTTP/1.1',...args],
      {cwd:temp,windowsHide:true,timeout:80000,env:{...process.env,GIT_TERMINAL_PROMPT:'0'}})).stdout.trim();
    await git('clone','--single-branch','--depth','1','--branch','main',origin,'.');
    const reader = join(temp,'reader');
    let previous;
    try { previous = JSON.parse(await readFile(join(reader,'data/current.json'),'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const existing = await readdir(reader).catch(e => {
        if (e.code !== 'ENOENT') throw e;
        return [];
      });
      assert(!existing.length, 'reader 已有内容但缺少日报索引，已停止覆盖');
      await readFile(join(temp,'.github/workflows/pages.yml'),'utf8');
    }
    if (previous === undefined || await canPublish(previous,issue,cards,localReader(reader))) {
      await cp(output,join(temp,'reader'),{recursive:true});
      await git('-c','core.autocrlf=false','add','--','reader');
      const staged = (await git('diff','--cached','--name-only')).split('\n').filter(Boolean);
      assert(staged.every(f=>f.startsWith('reader/')));
      if (staged.length) {
        await git('-c','user.name=AI Infra News','-c','user.email=ai-infra-news@users.noreply.github.com',
          'commit','-m','Publish AI Infra digest ' + issue);
        await git('push','origin','HEAD:main');
      }
    }
  } finally { await cleanupCheckout(temp); }
}

if (import.meta.main) await main();
