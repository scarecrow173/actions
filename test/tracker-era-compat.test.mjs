import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import { test } from 'node:test';
import { createProof } from '../packages/core/src/proof.ts';
import { run, RetiredJobsEvidence, createTrackerScope, renderMarker } from '../packages/track-ci/src/engine.ts';
const read=name=>JSON.parse(readFileSync(new URL(name,import.meta.url)));
const profiles={synvelis:read('../examples/tracker-profiles/synvelis.json'),'audio-lens':read('../examples/tracker-profiles/audio-lens.json')};
const enginePolicy={synvelis:{frontier:'proof'},'audio-lens':{frontier:'native-failure'}};
const SHA_A='a'.repeat(40),SHA_B='b'.repeat(40),SHA_C='c'.repeat(40),SHA_D='d'.repeat(40);
const mkRun=(n,id,sha,conclusion,extras={})=>({
 id,head_sha:sha,head_branch:'main',event:'workflow_dispatch',conclusion,html_url:'https://github.com/scarecrow173/'+n+'/actions/runs/'+id,
 run_attempt:1,updated_at:'2026-12-06T10:00:'+String(id).padStart(2,'0')+'Z',status:'completed',path:'.github/workflows/ci.yml',name:'ci',
 repository:{full_name:'scarecrow173/'+n},head_repository:{full_name:'scarecrow173/'+n,fork:false},...extras,
});
const positive=(n,r,era)=>{
 const p=profiles[n],g=p.generations?.eras.find(x=>x.id===era);
 const names=g?.requiredJobs??[...p.requiredJobs,...(p.optionalJobs??[])];
 const marksFor=name=>(g?(g.cover?.markers??g.markers).filter(x=>x.job===name).map(x=>x.step):[p.checkoutStep]);
 return names.map((name,i)=>({id:r.id*1000+r.run_attempt*100+i+1,run_id:r.id,run_attempt:r.run_attempt,head_sha:r.head_sha,name,
   status:'completed',conclusion:'success',steps:marksFor(name).map((name,i)=>({name,number:i+1,status:'completed',conclusion:'success'}))}));
};
const negative=(n,r,era)=>{const a=positive(n,r,era);a.find(j=>j.name==='verify (windows-latest)').conclusion='failure';return a;};
const issue=(sc,row)=>({
 number:15,body:renderMarker(sc,{
  latest:{runId:row.id,attempt:row.run_attempt,updatedAt:row.updated_at},
  failure:{sha:row.head_sha,runId:row.id,attempt:row.run_attempt,updatedAt:row.updated_at,runUrl:row.html_url,conclusion:'failure',firstSha:row.head_sha,firstAt:row.updated_at,lastAt:row.updated_at,jobs:[]},history:[],operationalNote:null,
 }),
});
function mock(n,records,known,relation,mainSha){
 const sc=createTrackerScope({repo:'scarecrow173/'+n,workflow:'ci',workflowFile:'ci.yml',branch:'main',title:'Full CI'}), calls=[], fetches=[], history=records.map(x=>x.run), issues=known?[issue(sc,known)]:[];
 const data=id=>{const x=records.find(e=>e.run.id===id);if(!x)throw Error('unknown fixture');return x;};
 const request=async path=>{
   const url=new URL(path,'https://api.github.com');
   const match=/\/actions\/runs\/(\d+)(?:\/attempts\/(\d+)\/jobs|\/(jobs))?$/.exec(url.pathname);
   if(!match)throw Error('unexpected mock request '+url.pathname);
   const [_,id,attempt,all]=match,x=data(Number(id));
   if(!attempt&&!all)return x.run;
   fetches.push([Number(id),attempt??'all']);
   if(x.jobs==='404')throw Error('Full CI Jobs API HTTP 404');
   const jobs=all?(x.all??x.jobs):x.jobs.filter(y=>y.run_attempt===Number(attempt));
   return {total_count:jobs.length,jobs};
 };
 const c={calls,fetches,request,ensureLabel:async()=>{},listOpenIssues:async()=>issues,
  getRunHistory:async()=>history,getRunJobs:async id=>data(id).jobs.filter(x=>x.run_attempt===data(id).run.run_attempt),
  compareCommits:async (a,b)=>a===b?'identical':(relation??'ahead'),getBranchHead:async()=>({sha:mainSha??history[0].head_sha}),
  createIssue:async()=>{calls.push('create');return{number:99};},updateIssue:async()=>calls.push('update'),
  addComment:async()=>calls.push('comment'),closeIssue:async()=>calls.push('close'),
 };
 return {request,c,sc};
}
function normalized(result) {return (result.actions??result.applied).map(a=>a.type).join(',');}
// These golden decisions were validated against the then-deployed consumers
// (Synvelis 94e8b8e, AudioLens 197e7f1, Ruviform management eed590e0).
// The compact Synvelis capture preserves identity, job outcomes and proof/failure
// receipts from public actions/runs/49091212904 and actions/runs/49255655247.
// All endpoints and mutations in this test are memory-only functions.
function check(name,n,records,{known,relation,mainSha,expected,expectedStrict}={}){
 for(const reconcile of [false,true]){
  test(n+' '+name+' ['+(reconcile?'reconcile':'event')+']',async()=>{
   const payload=reconcile?undefined:{action:'completed',workflow_run:records[0].run};
   const shared=mock(n,records,known,relation,mainSha);
   const proof=createProof(profiles[n]);
   shared.c.getFullCiAttempt=r=>proof.readAttempt(async path=>{
     try{return await shared.request(path);}catch(e){if(e.message.endsWith('HTTP 404'))throw new RetiredJobsEvidence(e.message);throw e;}
    },shared.sc.repo,r);
   const args={payload,scope:shared.sc,client:shared.c,reconcile,proof,historyPolicy:enginePolicy[n],dryRun:false};
   if(expectedStrict){
     await assert.rejects(run(args),/CI evidence lacks the current attempt/);
     assert.deepEqual(shared.c.calls,[]);
     return;
   }
   const result=await run(args);
   assert.equal(normalized(result),expected);
   assert.deepEqual(shared.c.calls,({noop:[],update:['update'],create:['create'],'close-recovered':['comment','close']})[expected]);
  });
 }
}
const [old,fresh]=read('./fixtures/synvelis-legacy-actions.json');
check('historical pair: no issue','synvelis',[fresh,old],{expected:'noop'});
check('historical pair: existing blocked','synvelis',[fresh,old],{known:old.run,expected:'update'});
for(const [n,era,failureEra] of [['synvelis','current','current'],['audio-lens','v2','v2']]){
 const fail=mkRun(n,10,SHA_A,'failure'), pass=mkRun(n,30,SHA_C,'success'), stale=mkRun(n,20,SHA_B,'success'), pending=mkRun(n,40,SHA_D,null,{status:'in_progress'});
 const f={run:fail,jobs:negative(n,fail,failureEra)},p={run:pass,jobs:positive(n,pass,era)};
 check('current recovery',n,[p,f],{known:fail,expected:'close-recovered'});
 check('older success Jobs404 cannot block coordinated verified coverage',n,[p,{run:stale,jobs:'404'},f],{known:fail,expected:'close-recovered'});
 check('pending newer attempt forbids close',n,[p,{run:pending,jobs:[]},f],{known:fail,mainSha:pending.head_sha,expected:'update'});
}
for(const era of ['v0','v1','v2']){
 const n='audio-lens',fail=mkRun(n,11,SHA_A,'failure'),pass=mkRun(n,31,SHA_B,'success');
 const p={run:pass,jobs:positive(n,pass,era)},f={run:fail,jobs:negative(n,fail,'v2')};
 check(era+' no issue',n,[p,f],{expected:'noop'});
 check(era+' existing issue',n,[p,f],{known:fail,expected:era==='v0'?'update':'close-recovered'});
 if(era==='v2'){
  const expired={run:mkRun(n,41,SHA_C,'success'),jobs:'404'};
  check('newest Jobs404 falls back without false close',n,[expired,p,f],{known:fail,mainSha:pass.head_sha,expected:'update'});
 }
 if(era==='v0'){
  check(era+' diverged historical proof',n,[p,f],{relation:'diverged',expected:'create'});
  check(era+' unknown historical coverage',n,[p,f],{relation:'unknown',expected:'noop'});
 }
}
for(const n of ['synvelis','audio-lens']){
 const era=n==='synvelis'?'current':'v2', fail=mkRun(n,11,SHA_A,'failure'),first=mkRun(n,31,SHA_B,'success'),retry={...first,run_attempt:2};
 const a1=positive(n,first,era), a2=positive(n,retry,era).slice(0,1);
 const f={run:fail,jobs:negative(n,fail,era)};
 check('same-schema partial rerun',n,[{run:retry,jobs:a2,all:[...a2,...a1]},f],{known:fail,expected:'close-recovered'});
 check('partial rerun without an intact prior Jobs view',n,[{run:retry,jobs:a2,all:a1},f],n==='audio-lens'?{known:fail,expected:'update',expectedStrict:/^error:CI evidence lacks the current attempt$/}:{known:fail,expected:'update'});
 if(n==='audio-lens'){
  check('mixed-generation partial rerun',n,[{run:retry,jobs:a2,all:[...a2,...positive(n,first,'v1')]},f],{known:fail,expected:'update'});
 }
}
