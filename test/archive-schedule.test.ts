import {paperTopic} from '../src/app/paper-topic.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {mkdtempDisposableSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {openDatabase} from '../src/db/connection.js';
import {writeJsonFile} from '../src/core/json.js';
import {issueWindow} from '../src/core/time.js';
import {scanDaily} from '../src/collectors/daily.js';
import {dailyTick, scheduleSlot} from '../src/app/daily-schedule.js';
import {configuredSources, createDailyManifest, readManifest} from '../src/app/daily.js';
import {discoverRepositories, runRepositoryJob} from '../src/app/archive-repositories.js';
import {officialCode} from '../src/core/paper-code.js';
import {decideRepository, pendingRepositories, trackedRepositories} from '../src/app/repository-tracking.js';
import {decide} from '../src/app/review.js';
import {getReport} from '../src/app/queries.js';

test('paper tags distinguish compiler construction and kernel fusion from the workload',()=>{
  const active=new Set(['compiler','compiler/graph']);
  const title='An Agent-Assisted Meta-Compiler for Accelerators';
  const abstract='We present a system with which agents build an optimizing compiler for a new accelerator.';
  assert.equal(paperTopic('compiler/codegen',title,abstract,active),'compiler');
  const fusion='Fusing Speculative Decoding in One Persistent MegaKernel';
  const method='We present an approach that fuses drafting and verification into one persistent MegaKernel launch.';
  assert.equal(paperTopic('runtime/serving',fusion,method,active),'compiler/graph');
  assert.equal(paperTopic('runtime/serving',fusion,method,new Set()),'runtime/serving');
  assert.equal(paperTopic('runtime/serving',fusion,'We compare to a fused baseline.',active),'runtime/serving');
  assert.equal(paperTopic('compiler/codegen',title,'We generate an operator.',active),'compiler/codegen');
});

const input = {key:'2612.12345v1',title:'Sample GPU Kernel Compiler',text:'',urls:['https://arxiv.org/abs/2612.12345v1']};
const signal = new AbortController().signal;
const none = async () => '';
const empty = {read:none,search:async()=>[],review:async()=>({matches:[]})};
test('archive links require implementation evidence, disallow baselines and future releases',async()=>{
  assert.deepEqual(officialCode('The baseline code is available at https://github.com/not/mine. Our code and data will be released at https://gitcode.com/team/pending.'),[]);
  for(const lead of ['Our evaluation framework and agent runner are publicly available at','Our implementation is publicly available at','Code:']){
    assert.equal(officialCode(lead+' https://github.com/org/demo.')[0].key,'org/demo');
  }
  const result = await discoverRepositories({...input,text:'Code: https://gitcode.com/team/impl.'},empty,signal);
  assert.deepEqual(result.evidence.map(e=>e.key),['https://gitcode.com/team/impl']);
});
test('public search needs a matching README and a literal ownership claim, not just model output',async()=>{
  const quote = 'Official implementation of Sample GPU Kernel Compiler';
  const result = await discoverRepositories(input,{...empty,
    search:async()=>['https://github.com/author/demo','https://github.com/other/baseline'],
    read:async url=>url.includes('author/demo')?quote:'unofficial implementation of Sample GPU Kernel Compiler',
    review:async data=>{assert.equal(JSON.parse(data).candidates.length,1);return {matches:[
      {key:'author/demo',quote},{key:'other/baseline',quote},{key:'invented/repo',quote}]};},
  },signal);
  assert.deepEqual(result.evidence.map(e=>e.key),['author/demo']);
  const queried:string[]=[];
  await discoverRepositories({...input,text:'Project page: https://sample.org/demo'},{
    ...empty,search:async (title,key)=>{queried.push(title,key);return [];},
    read:async url=>{queried.push(url);return '';},
  },signal);
  assert.deepEqual(queried,[input.title,input.key]);
});
test('paper index links require exact project, implementation evidence and review even without an arXiv ID in README',async()=>{
  const title='SampleGPU: A Kernel Compiler';
  const excerpt='The authors released SampleGPU as open source at github.com/lab/SampleGPU.';
  const url='https://index.example/papers/2612.12345';
  const io={...empty,read:async()=> 'SampleGPU implements this GPU kernel compiler.',
    review:async()=>({matches:[{key:'lab/SampleGPU',quote:excerpt}]})};
  for(const [name,quote,n] of [['SampleGPU',excerpt,1],['OtherGPU',excerpt,0],['SampleGPU','Baseline: '+excerpt,0]] as const){
    const result=await discoverRepositories({...input,title:title.replace('SampleGPU',name)},
      {...io,search:async()=>[{title,url,excerpt:quote}]},signal);
    assert.equal(result.evidence.length,n);
    if(n) assert.equal(result.evidence[0].url,url);
  }
});
test('a late delivery supplements a published issue once in the same slot and survives failed review', async t => {
  const db=openDatabase(':memory:');
  t.after(()=>db.close());
  const directory=mkdtempDisposableSync(join(tmpdir(),'late-'));
  t.after(()=>directory.remove());
  const issue='2026-12-18', window=issueWindow(issue);
  const sources={repositories:[],feeds:[configuredSources(db).feeds[0]],accounts:[],paperAuthors:[],categories:[],mirrors:[]};
  async function create(id:string) {
    return createDailyManifest(window,await scanDaily(sources,window,1,async()=>'<rss><item><pubDate>'+window.from+
      '</pubDate><title>GPU compiler '+id+'</title><link>https://blog.example.org/'+id+'</link></item></rss>'));
  }
  const first=await create('first');
  let reviews=0,sync=0;
  const tick=()=>dailyTick(db,directory.path,new Date(issue+'T17:48:00+08:00'),{pages:{owner:'example',from:issue}},{
    async collect(_,file){writeJsonFile(file,first);},async enrich(){},async sync(){sync++;},
    async assess(value) {
      if (++reviews===2) throw Error('offline');
      if (reviews===3) await deliver('excluded');
      const m=readManifest(value);
      assert.equal(m.collection.records.length,1);
      return {schemaVersion:2,manifestHash:m.manifestHash,entries:reviews===4?[]:[{
        primary:m.collection.records[0].alias,eventKind:'technical_update',topicId:'compiler',
        title:'编译器新增 GPU 支持',reasonToRead:'新增编译路径',summary:{digest:'新增 GPU 编译路径。'}}]};
    },
  });
  const deliver=async (id:string)=>{
    const [item]=(await create(id)).collection.records;
    db.prepare('INSERT INTO collection_supplement VALUES (?,?,?)').run(item.alias,issue,JSON.stringify(item.record));
  };
  await tick();
  const original=getReport(db,issue).items[0].revision_id;
  await deliver('second');
  await assert.rejects(tick(),/offline/);
  assert.equal(db.prepare('SELECT count(*) n FROM collection_supplement').get()?.n,1);
  await tick();
  assert.equal(getReport(db,issue).items.length,2);
  assert.equal(db.prepare('SELECT count(*) n FROM collection_supplement').get()?.n,1);
  await tick();
  await tick();
  const items=getReport(db,issue).items;
  assert(items.some(i=>i.revision_id===original));
  assert.deepEqual([items.length,reviews,sync],[2,4,2]);
  assert.equal(db.prepare('SELECT count(*) n FROM collection_supplement').get()?.n,0);
});

test('an empty issue receives its first story after the last daily check without another collection',async t=>{
  const db=openDatabase(':memory:');
  t.after(()=>db.close());
  const directory=mkdtempDisposableSync(join(tmpdir(),'late-empty-'));
  t.after(()=>directory.remove());
  const issue='2026-12-18',window=issueWindow(issue);
  const sources={repositories:[],feeds:[configuredSources(db).feeds[0]],accounts:[],paperAuthors:[],categories:[],mirrors:[]};
  const first=createDailyManifest(window,await scanDaily({...sources,feeds:[]},window,1));
  const [late]=createDailyManifest(window,await scanDaily(sources,window,1,async()=>'<rss><item><pubDate>'+window.from+
    '</pubDate><title>GPU compiler</title><link>https://blog.example.org/late</link></item></rss>')).collection.records;
  let collected=0,reviews=0;
  const tick=()=>dailyTick(db,directory.path,new Date(issue+'T18:03:00+08:00'),{},{
    async collect(_,file){collected++;writeJsonFile(file,first);},async enrich(){},async sync(){},
    async assess(value){
      reviews++;
      const m=readManifest(value);
      return {schemaVersion:2,manifestHash:m.manifestHash,entries:m.recoveryOf?[{
        primary:late.alias,eventKind:'technical_update',topicId:'compiler',title:'编译器新增 GPU 支持',
        reasonToRead:'新增编译路径',summary:{digest:'新增 GPU 编译路径。'}}]:[]};
    }
  });
  assert.equal(await tick(),'no-edition');
  db.prepare('INSERT INTO collection_supplement VALUES (?,?,?)').run(late.alias,issue,JSON.stringify(late.record));
  assert.equal(await tick(),'local');
  assert.equal(await tick(),'local');
  assert.deepEqual([collected,reviews,getReport(db,issue).items.length],[1,2,1]);
});

test('empty daily edition recovers once without a second collection, retries publication independently and handles archive jobs',async t=>{
  const db=openDatabase(':memory:');
  t.after(()=>db.close());
  const directory=mkdtempDisposableSync(join(tmpdir(),'schedule-'));
  t.after(()=>directory.remove());
  const issue='2026-12-18', window=issueWindow(issue);
  const at=(time:string)=>new Date(issue+'T'+time+':00+08:00');
  const feed=configuredSources(db).feeds[0];
  const sources={ repositories:[], feeds:[feed], accounts:[], paperAuthors:[], categories:[], mirrors:[] };
  const first=createDailyManifest(window,await scanDaily({...sources,feeds:[]},window,1));
  const record=createDailyManifest(window,await scanDaily(sources,window,1,async()=>'<rss><item><pubDate>'+window.from+
    '</pubDate><title>Compiler adds GPU code generation</title><link>https://blog.example.org/article</link></item></rss>')).collection.records[0];
  const pages={owner:'example',from:issue};
  let collection=0,review=0,sync=0;
  const run=(time:string)=>dailyTick(db,directory.path,at(time),{pages},{
    async collect(day,path){assert.equal(day,issue); collection++;writeJsonFile(path,first);},
    async assess(manifest){review++;const m=readManifest(manifest);return {schemaVersion:2,manifestHash:m.manifestHash,entries:m.recoveryOf ? [{
      primary:record.alias,eventKind:'technical_update',topicId:'compiler',title:'编译器支持 GPU 代码生成',
      reasonToRead:'新增编译路径',summary:{digest:'新增 GPU 编译路径。'}}] : []};},
    async enrich(){},async sync(){if(++sync===1)throw Error('offline');},
  });
  assert.equal(scheduleSlot(at('17:40')).slot,'1740');
  assert.equal(await run('13:39'),'waiting');
  assert.equal(await run('13:40'),'no-edition');
  db.prepare('INSERT INTO collection_supplement VALUES (?,?,?)').run(record.alias,issue,JSON.stringify(record.record));
  assert.equal(await run('14:39'),'no-edition');
  await assert.rejects(run('14:40'),/offline/);
  assert.equal(await run('14:42'),'synced');
  assert.equal(await run('14:47'),'synced');
  assert.equal(await run('17:40'),'synced');
  assert.deepEqual([collection,review,sync],[1,2,3]);
  const row=getReport(db,issue).items[0];
  // Old markers contain a count but cannot prove the right content was served.
  writeJsonFile(join(directory.path,issue,'synced-1740.json'),{count:1});
  assert.equal(await run('17:41'),'synced');
  assert.equal(sync,4);
  db.prepare('UPDATE event_revision SET title=? WHERE id=?').run('编译器新增 GPU 代码生成路径',row.revision_id);
  assert.equal(await run('17:42'),'synced');
  assert.equal(await run('17:43'),'synced');
  assert.deepEqual([collection,review,sync],[1,2,5]);
  assert.equal(row.section,'new');
  decide(db,{itemId:row.item_id,expectedVersion:0,action:'archive',requestId:'archive-1'});
  await runRepositoryJob(db,signal,{...empty,search:async()=>{throw Error('offline');}});
  assert.equal(db.prepare('SELECT attempts FROM archive_repository_job').get()?.attempts,1);
  assert.equal(await runRepositoryJob(db,signal,empty),false);
  db.exec('UPDATE archive_repository_job SET due=0');
  await runRepositoryJob(db,signal,{...empty,search:async()=>['https://gitcode.com/team/demo'],read:async()=> 'Official implementation of Compiler adds GPU code generation',review:async()=>({matches:[{key:'https://gitcode.com/team/demo',quote:'Official implementation of Compiler adds GPU code generation'}]})});
  const repository='https://gitcode.com/team/demo';
  assert.equal(pendingRepositories(db)[0]?.repository,repository);
  decideRepository(db,new URLSearchParams({repository,action:'skip'}));
  db.exec('UPDATE archive_repository_job SET due=0');
  await runRepositoryJob(db,signal,{...empty,search:async()=>['https://gitcode.com/team/demo'],read:async()=> 'Official implementation of Compiler adds GPU code generation',review:async()=>({matches:[{key:'https://gitcode.com/team/demo',quote:'Official implementation of Compiler adds GPU code generation'}]})});
  assert.deepEqual(pendingRepositories(db),[]);
  assert(!trackedRepositories(db).some(r=>r.repository===repository));
  decide(db,{itemId:row.item_id,expectedVersion:1,action:'restore',requestId:'restore-1'});
  assert.equal(db.prepare('SELECT count(*) n FROM archive_repository_job').get()?.n,0);
});
