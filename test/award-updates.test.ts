import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { awardRelease, awardStatus, effectiveAwards, monthlyAwards, setAwardAuto, updateAwards } from '../src/app/award-updates.js';
import { settingsPage } from '../src/web/settings.js';
import { openDatabase, root } from '../src/db/connection.js';

const row = (year: number) => ({ year, venue: 'Demo', award: 'Best Paper', title: 'Study ' + year,
  sourceUrl: 'https://example.org/results', privateNote: 'private field' });
function fixture(dir: string, years: number[]) {
  mkdirSync(join(dir, 'config'), {recursive: true});
  writeFileSync(join(dir, 'config/paper-awards.json'), JSON.stringify(years.map(row)));
  writeFileSync(join(dir, 'config/paper-credit-highlights.json'), JSON.stringify({institutions:['IBM'], authors: {id:'private field'}}));
}

test('public award release skips unchanged years, respects local edits and supports offline monthly checks', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'award-test-'));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  fixture(dir,[2025]);
  const source = join(dir,'publisher');
  fixture(source,[2025,2026]);
  const overrides = join(dir,'var/overrides');
  mkdirSync(overrides,{recursive:true});
  const custom = join(overrides,'paper-awards.json');
  const original = JSON.stringify([row(2024),{...row(2026), authors:['Local']}]);
  writeFileSync(custom,original);
  writeFileSync(join(overrides,'paper-credit-highlights.json'),JSON.stringify({institutions:['Local Inc']}));
  const files = awardRelease(source);
  assert.ok(![...files.values()].join('').includes('private field'));
  const calls: string[] = [];
  const request: typeof fetch = async url => {
    const name = String(url).split('/').at(-1)!;
    calls.push(name);
    return new Response(files.get(name));
  };
  const now = new Date(2026,11,5);
  setAwardAuto(dir,false);
  assert.equal(await monthlyAwards(dir,request,now),'skipped');
  assert.equal(calls.length,0);
  setAwardAuto(dir,true);
  assert.equal(await monthlyAwards(dir,request,now),'updated');
  assert.deepEqual(calls,['manifest.json','2026.json']);
  assert.equal(awardStatus(dir).count,2);
  assert.deepEqual(effectiveAwards(dir).highlights.institutions,['IBM','Local Inc']);
  assert.equal(effectiveAwards(dir).awards.length,3);
  assert.deepEqual(effectiveAwards(dir).awards.find(r=>r.year===2026)?.authors,['Local']);
  assert.equal(await monthlyAwards(dir,request,now),'skipped');
  assert.equal(await monthlyAwards(dir,request,new Date(2027,0,1)),'current');
  assert.equal(await updateAwards(dir,request),'current');
  assert.deepEqual(calls.slice(2),['manifest.json','manifest.json']);
  assert.equal(readFileSync(custom,'utf8'),original);
  const status = awardStatus(dir);
  await assert.rejects(updateAwards(dir,async ()=>new Response('',{status:404})));
  await assert.rejects(updateAwards(dir,async ()=>{throw new Error('offline')}));
  const manifest = JSON.parse(files.get('manifest.json')!);
  manifest.published = '2099-01-01T00:00:00Z';
  manifest.files['2026.json'] = '0'.repeat(64);
  files.set('manifest.json',JSON.stringify(manifest));
  await assert.rejects(updateAwards(dir,request),/校验失败/);
  assert.deepEqual(awardStatus(dir),status);
  writeFileSync(join(dir,'var/award-data/current.json'),'{');
  assert.equal(awardStatus(dir).count,1);
});

test('bundled award data exports and the local settings page offers updates', () => {
  const release = awardRelease(root);
  assert.ok(release.has('2026.json') && release.has('highlights.json'));
  const db = openDatabase(':memory:');
  try {
    const html = settingsPage(db,new URLSearchParams('tab=awards'));
    assert.match(html,/更新奖项库/);
    assert.match(html,/每月首次启动/);
    assert.match(html,/role="switch" id="award-auto" aria-checked="(true|false)"/);
    assert.doesNotMatch(html,/>保存<\/button>/);
    const papers = settingsPage(db, new URLSearchParams('tab=papers'));
    assert.doesNotMatch(papers, /添加关键词组|paper-add-rule|name="directionId"/);
    assert.match(papers, /添加论文方向/);
  } finally { db.close(); }
});
