import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canPublish, currentCards, matchesEdition } from './publish-pages.mjs';

const issue = '2026-12-21';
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
