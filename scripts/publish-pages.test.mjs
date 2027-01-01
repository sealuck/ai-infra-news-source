import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canPublish, cleanupCheckout, currentCards, matchesEdition, readPublishedFile } from './publish-pages.mjs';
import { SourceHttpError } from '../dist/src/collectors/arxiv.js';

const issue = '2026-12-21';
test('a locked temporary checkout cannot replace a Git error or prevent live verification',async()=>{
  const warnings=[];
  const cleanup=()=>cleanupCheckout('checkout',async(path,options)=>{
    assert.equal(path,'checkout');
    assert(options.recursive && options.maxRetries > 0 && options.retryDelay > 0);
    throw new Error('EBUSY');
  },(...args)=>warnings.push(args));
  await cleanup();
  const pushError=new Error('git push failed');
  await assert.rejects(async()=>{
    try { throw pushError; } finally { await cleanup(); }
  },e=>e===pushError);
  assert.deepEqual(warnings.map(args=>args.slice(1)),[['checkout','EBUSY'],['checkout','EBUSY']]);
});

test('a temporary Pages timeout retries only the failed read and preserves HTTP status',async()=>{
  const url='https://example.github.io/ai-infra-news/inbox/';
  let calls=0;
  const html=await readPublishedFile(url,async address=>{
    assert.equal(address.split('?')[0],url);
    if (++calls===1) throw new DOMException('timeout','TimeoutError');
    return 'published';
  });
  assert.equal(html,'published');
  assert.equal(calls,2);
  for (const status of [404,429]) {
    let attempts=0;
    const error=new SourceHttpError(status,url);
    await assert.rejects(readPublishedFile(url,async()=>{ attempts++; throw error; }),e=>e===error);
    assert.equal(attempts,1);
  }
});

function edition(ids) {
  const cards = ids.map(id => '<article id="review-'+id+'" data-review-row>'+id+'</article>');
  const manifest = { through: issue, pageSize: 2,
    records: ids.map((title,i)=>({title,chunk:Math.floor(i/2),index:i%2})) };
  const files = {'data/current.json':JSON.stringify(manifest),'inbox/':cards.join('')};
  for (let i=0;i<ids.length;i+=2) files['data/current-'+i/2+'.json']=JSON.stringify(cards.slice(i,i+2));
  return {cards,manifest,files,load:path=>files[path]};
}

test('same-day supplements require all cards, including later chunks and the rendered inbox',async()=>{
  const old=edition(['a','b']);
  const {manifest,cards,load,files}=edition(['a','b','c']);
  assert.deepEqual(await currentCards(manifest,load),cards);
  assert.equal(await matchesEdition(manifest,cards,old.load),false);
  assert.equal(await canPublish(old.manifest,issue,cards,old.load),true);
  assert.equal(await matchesEdition(manifest,cards,load),true);
  files['inbox/']=old.files['inbox/'];
  assert.equal(await matchesEdition(manifest,cards,load),false);
  files['inbox/']=cards.join('');
  files['data/current-1.json']=JSON.stringify(['stale']);
  assert.equal(await matchesEdition(manifest,cards,load),false);
});

test('equal counts do not imply equal content, and publishing cannot discard remote work',async()=>{
  const a=edition(['a','b']), b=edition(['a','x']);
  assert.equal(await matchesEdition(a.manifest,a.cards,b.load),false);
  await assert.rejects(canPublish(b.manifest,issue,a.cards,b.load),/停止覆盖/);
  assert.equal(await canPublish({...b.manifest,through:'2026-12-22'},issue,a.cards,b.load),false);
  assert.equal(await matchesEdition({...a.manifest,detailsHash:'changed'},a.cards,a.load),false);
});
