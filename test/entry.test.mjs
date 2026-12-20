import test from "node:test";
import { parse } from "yaml";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const root=fileURLToPath(new URL("../",import.meta.url));
const repo="new-owner/not-a-rust-app", branch="trunk", sha="a".repeat(40);
const profile={workflowFile:"quality.yml",checkoutStep:"Identity checked",requiredJobs:["build","unit"]};
function fixture(t,opts={}) {
  const dir=mkdtempSync(join(tmpdir(),"actions-entry-test-"));
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  const write=(key,s)=>{const path=join(dir,key);writeFileSync(path,s);return path;};
  const log=write("requests",""), output=write("output",""), summary=write("summary","");
  const recorder=write("http-fixture.mjs",`
import {appendFileSync} from "node:fs";
globalThis.fetch=async(url,options={})=>{
 if (options.headers.Authorization !== "Bearer local-fiction") throw Error("unexpected token");
 const method=options.method??"GET"; appendFileSync(${JSON.stringify(log)},method+" "+url+"\\n");
 if(method!=="GET") throw Error("dry run MUST NOT write");
 const u=new URL(url), p=u.pathname;
 if(u.origin!=="https://api.github.com") throw Error("unexpected host");
 const repo=${JSON.stringify(repo)}, branch=${JSON.stringify(branch)};
 if(p!=="/repos/"+repo) throw Error("unexpected route "+p);
 return new Response(JSON.stringify({full_name:repo,default_branch:branch}),{status:200});
};
`);
  const path=write("event.json",JSON.stringify(opts.payload??{repository:{full_name:repo,default_branch:branch}}));
  const env={PATH:dir+":"+process.env.PATH,HOME:dir,RUNNER_TEMP:dir,GITHUB_API_URL:"https://api.github.com",GITHUB_SERVER_URL:"https://github.com",GITHUB_REPOSITORY:repo,GITHUB_REF:"refs/heads/"+branch,GITHUB_EVENT_NAME:"schedule",GITHUB_EVENT_PATH:path,GITHUB_OUTPUT:output,GITHUB_STEP_SUMMARY:summary,INPUT_PROFILE:JSON.stringify(profile),INPUT_TOKEN:"local-fiction","INPUT_WORKFLOW-NAME":"Nightly Quality",...opts.env};
  // Executable fixture stands in for the hosted runner's gh binary; records every invocation.
  const gh=write("gh",opts.gh ?? `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
[ "$GH_HOST" = github.com ] && [ "$GH_TOKEN" = local-fiction ] || exit 80
case "$*" in
 *"-X"*|*"-f "*) exit 83 ;;
 *"/actions/workflows/quality.yml/runs?"*) printf '%s\\n' '{"total_count":0,"workflow_runs":[]}' ;;
 *"/branches/trunk"*) printf '%s\\n' '{"commit":{"sha":"${sha}"}}' ;;
 *"/issues?"*) exit 0 ;;
 *) exit 84 ;;
esac
`);
  chmodSync(gh,0o700);
  const call=()=>{
    const kind="track-ci";
    const original=join(root,"actions",kind);
    const manifest=parse(readFileSync(join(original,"action.yml"),"utf8"));
    assert.equal(manifest.runs?.using, "node24");
    const main=manifest.runs.main;
    assert.equal(main, "dist/index.mjs", "published action must specify its distributable bundle");
    // Run a copy of exactly the distribution file; no lib/, src/, or
    // development node_modules exist relative to the isolated entrypoint.
    const distribution=join(dir,kind);
    mkdirSync(join(distribution,"dist"),{recursive:true});
    const publishedEntry=join(distribution,main);
    copyFileSync(join(original,main),publishedEntry);
    return spawnSync(process.execPath,["--import",recorder,publishedEntry],{cwd:distribution,env,encoding:"utf8"});
  };
  return {env,call,log:()=>readFileSync(log,"utf8"),outputs:()=>readFileSync(output,"utf8"),summary:()=>readFileSync(summary,"utf8")};
}
test("tracker native entry reconciles from gh history without creating a label or issue in shadow mode",t=>{
 const f=fixture(t); const result=f.call();
 assert.equal(result.status,0,result.stderr);assert.match(f.log(),/quality\.yml\/runs/);
 assert.doesNotMatch(f.log(),/(POST|PATCH| -f |\/labels\/)/);
 assert.match(f.outputs(),/^decision=ignored$/m);assert.match(f.summary(),/dry run/);
 const path=f.outputs().match(/^report-path=(.*)$/m)[1];
 const report=JSON.parse(readFileSync(path));assert.equal(report.scope.branch,"trunk");assert.equal(report.scope.workflow,"Nightly Quality");
 assert.doesNotMatch(JSON.stringify(report),/local-fiction/);
});
for (const [name,opts] of [
 ["missing writable runner report destination",{env:{GITHUB_OUTPUT:"", "INPUT_DRY-RUN":"false"}}],
 ["pull_request_target",{env:{GITHUB_EVENT_NAME:"pull_request_target"}}],
 ["manual non-default ref",{env:{GITHUB_REF:"refs/heads/dev","INPUT_DRY-RUN":"false",GITHUB_EVENT_NAME:"workflow_dispatch"}}],
 ["case-sensitive opt-in",{env:{"INPUT_DRY-RUN":"FALSE"}}],
 ["foreign event repository",{payload:{repository:{full_name:"other/foreign"}}}],
 ["non-GitHub service",{env:{GITHUB_API_URL:"https://example.test"}}],
 ["history policy alone",{env:{"INPUT_HISTORY-POLICY":'{"frontier":"native-failure"}'}}],
 ["history policy cannot load a caller path",{env:{"INPUT_HISTORY-POLICY":"../policy.js"}}],
 ["non-data profile",{env:{INPUT_PROFILE:JSON.stringify({...profile,script:"echo example"})}}],
]) test("tracker entry refuses "+name+" without touching issues or workflow history",t=>{
 const f=fixture(t,opts);const result=f.call();assert.equal(result.status,1);
 assert.doesNotMatch(f.log(),/POST|PATCH|\/actions\/workflows/);assert.equal(f.outputs(),"");
 assert.doesNotMatch(result.stderr,/local-fiction/);
});

// Run the distributed bundle, not a helper: policy JSON and API metadata are
// the only evidence that can enter this isolated action directory.
const current = { id:"current", anyOf:[{allOf:["current"]}], requiredJobs:["build"],
 markers:[{job:"build",step:"Checkout now"}], stepFailures:["failure","timed_out"],
 proofOnNativeFailure:"failure" };
const retired = {id:"archived", anyOf:[{allOf:["old"]}], requiredJobs:["build"],
 markers:[], stepFailures:["failure","timed_out"], proofOnNativeFailure:"failure", coverOnly:true,
 cover:{markers:[{job:"build",step:"Checkout before"}],stepFailures:["failure","timed_out"],
   nativeFailureJobNames:["build"],nativeFailureConclusions:["failure","timed_out"]}};
const erasProfile={workflowFile:"quality.yml",checkoutStep:"Checkout now",requiredJobs:["build"],generations:{
 observe:"latest-per-job",signals:[{id:"current",kind:"step",name:"Checkout now"},{id:"old",kind:"step",name:"Checkout before"}],
 conflicts:[["current","old"]],eras:[current,retired],mixed:"failure",unmarked:"failure",mixedHistory:"always-read-history"}};
test("generations without an explicit history policy never modify Issues",t=>{
 const f=fixture(t,{env:{INPUT_PROFILE:JSON.stringify(erasProfile),"INPUT_DRY-RUN":"false"}});
 assert.equal(f.call().status,1);assert.doesNotMatch(f.log(),/issues\?|actions\/workflows|POST|PATCH/);
});
for(const frontier of ["proof","native-failure","ordinary-event","ordinary-reconcile"])for(const runKind of
  (frontier.startsWith("ordinary") ? ["archived","current","missing-old-lane","mixed"] : ["archived","current"]))
test("distributed "+frontier+" tracker applies the configured recovery proof; "+runKind,t=>{
 const ordinary=frontier.startsWith("ordinary");
 const row=(id,conclusion,head_sha)=>({id,run_attempt:1,status:"completed",conclusion,head_sha,
   head_branch:branch,head_repository:{full_name:repo},repository:{full_name:repo},name:"Nightly Quality",
   path:".github/workflows/quality.yml",event:"push",updated_at:"2026-01-0"+id+"T00:00:00Z",
   html_url:"https://github.com/"+repo+"/actions/runs/"+id});
 const old=row(1,"failure","b".repeat(40)), fresh=row(2,"success",sha);
 const state={latest:{runId:1,attempt:1,updatedAt:old.updated_at},
   failure:{runId:1,sha:old.head_sha,attempt:1,updatedAt:old.updated_at},history:[]};
 const body="<!-- ci-issue-tracker:"+JSON.stringify({v:1,scope:{repo,workflow:"Nightly Quality",branch},state})+" -->";
 const jobs=(run,stepName)=>({total_count:1,jobs:[{id:run.id*10,run_id:run.id,run_attempt:1,
   head_sha:run.head_sha,name:"build",status:"completed",conclusion:run.conclusion,
   steps:[{name:stepName,status:"completed",conclusion:"success"}]}]});
 const api=new Map([
  ["repos/"+repo+"/issues?labels=ci-failure&state=open&per_page=100", {number:7,body}],
  ["repos/"+repo+"/actions/workflows/quality.yml/runs?branch=trunk&per_page=50&page=1",{total_count:2,workflow_runs:[fresh,old]}],
  ["repos/"+repo+"/branches/trunk",{commit:{sha}}],
  ["repos/"+repo+"/compare/"+old.head_sha+"..."+sha,{status:"ahead"}],
  ["repos/"+repo+"/compare/"+sha+"..."+sha,{status:"identical"}],
 ]);
 for(const run of [old,fresh]) {
   const path="repos/"+repo+"/actions/runs/"+run.id;
   const proofRows=jobs(run,runKind==="current"?"Checkout now":"Checkout before");
   if(ordinary && ["archived","mixed"].includes(runKind)) {
     const j=structuredClone(proofRows.jobs[0]); j.id+=5; j.name="retired unit";
     if(runKind==="mixed") j.steps[0].name="Checkout now";
     proofRows.jobs.push(j); proofRows.total_count++;
   }
   api.set(path,run);api.set(path+"/attempts/1/jobs?per_page=100&page=1",proofRows);
 }
 const gh=`#!/usr/bin/env node
const fs=require("node:fs");
const args=process.argv.slice(2), p=args[1];
if (args[0]!=="api" || args.includes("-f") || args.includes("-X")) process.exit(85);
fs.appendFileSync(process.env.HOME+"/requests","gh-read "+p+"\\n");
const routes=new Map(${JSON.stringify([...api])});
if(!routes.has(p)) process.exit(86);
console.log(JSON.stringify(routes.get(p)));
`;
 const cfg=ordinary ? {workflowFile:"quality.yml",requiredJobs:["build"],checkoutStep:"Checkout now",
   priorCheckoutInventory:{checkoutStep:"Checkout before",additionalRequiredJobs:["retired unit"]}} : erasProfile;
 const f=fixture(t,{gh,env:{INPUT_PROFILE:JSON.stringify(cfg),...(ordinary?{}:{"INPUT_HISTORY-POLICY":JSON.stringify({frontier})}),
   GITHUB_EVENT_NAME:(frontier==="proof" || frontier==="ordinary-event")?"workflow_run":"schedule"},payload:{repository:{full_name:repo},action:"completed",workflow_run:fresh}});
 const result=f.call();assert.equal(result.status,0,result.stderr+"\n"+f.log());
 const report=JSON.parse(readFileSync(f.outputs().match(/^report-path=(.*)$/m)[1]));
 assert.equal(report.dryRun,true);assert.equal(report.canonical,7);
 assert.equal(report.actions.some(a=>a.type==="close-recovered"),runKind==="current" || (ordinary && runKind==="archived"));
 assert.match(f.log(),/runs\/2\/attempts\/1\/jobs/);
});

for (const [padding, passes] of [[32_768,true],[180_224,false]]) {
  test("history transport "+(passes?"accepts ordinary large":"rejects oversized")+" pages before any write",t=>{
    const gh=`#!/usr/bin/env node
const fs=require("node:fs"),a=process.argv.slice(2),endpoint=a[1];
fs.appendFileSync(process.env.HOME+"/requests",JSON.stringify(a)+"\\n");
if(a[0]!=="api" || a.includes("-f") || a.includes("-X"))process.exit(85);
if(endpoint.includes("/actions/workflows/")) console.log(JSON.stringify({total_count:50,
  workflow_runs:Array.from({length:50},(_,i)=>({id:i+1,head_branch:"elsewhere",display_title:"x".repeat(${padding})}))}));
else if(endpoint.includes("/branches/")) console.log(JSON.stringify({commit:{sha:"${sha}"}}));
else if(!endpoint.includes("/issues?"))process.exit(86);
`;
    const f=fixture(t,{gh}); const r=f.call();
    assert.equal(r.status,passes?0:1,r.stderr);
    assert.match(f.log(),/quality\.yml\/runs/);
    assert.doesNotMatch(f.log(),/"-f"|"-X"/);
    if(passes) assert.match(f.outputs(),/^report-path=/m);
    else { assert.equal(f.outputs(),""); assert.doesNotMatch(f.log(),/\/branches\//); }
  });
}

for (const incomplete of [false, true]) {
  test("packaged tracker " + (incomplete ? "holds on missing second-page evidence" : "uses relevant evidence from the second page"), t => {
    const gh = `#!/usr/bin/env node
const fs=require("node:fs"), args=process.argv.slice(2), u=new URL(args[1], "https://api.github.com/");
fs.appendFileSync(process.env.HOME+"/requests", JSON.stringify(args)+"\\n");
if(args[0]!=="api" || args.includes("-f") || args.includes("-X")) process.exit(85);
if(u.pathname.endsWith("/actions/workflows/quality.yml/runs")) {
  const n=Number(u.searchParams.get("page")), size=Number(u.searchParams.get("per_page"));
  if(size!==50 || ![1,2].includes(n)) process.exit(86);
  const rows=Array.from({length:n===2 && ${incomplete} ? 49 : size}, (_, i)=>{
    const id=(n-1)*size+i+1;
    if(id!==100) return {id, head_branch:"elsewhere",display_title:"x".repeat(24_000)};
    return {id,head_branch:"trunk",head_repository:{full_name:${JSON.stringify(repo)}},name:"Nightly Quality",
      path:".github/workflows/quality.yml",event:"push",status:"in_progress",head_sha:"${sha}",
      run_attempt:1,updated_at:"2026-12-20T00:00:00Z"};
  });
  console.log(JSON.stringify({total_count:100, workflow_runs:rows}));
} else if(u.pathname.endsWith("/branches/trunk")) console.log(JSON.stringify({commit:{sha:"${sha}"}}));
else if(!u.pathname.endsWith("/issues")) process.exit(87);
`;
    const f = fixture(t, {gh, env: {"INPUT_DRY-RUN": incomplete ? "false" : "true"}});
    const result = f.call();
    assert.equal(result.status, incomplete ? 1 : 0, result.stderr);
    const calls = [...f.log().matchAll(/quality\.yml\/runs\?branch=trunk&per_page=(\d+)&page=(\d+)/g)];
    assert.deepEqual(calls.map(m => Number(m[1])), incomplete ? [50,50] : [50,50,50]);
    assert.deepEqual(calls.map(m => Number(m[2])), incomplete ? [1,2] : [1,2,1]);
    assert.doesNotMatch(f.log(), /"-f"|"-X"|\/labels\//);
    if (incomplete) assert.equal(f.outputs(), "");
    else assert.match(f.outputs(), /^decision=pending$/m);
  });
}
