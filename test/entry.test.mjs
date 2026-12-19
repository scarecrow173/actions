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
import {appendFileSync,readFileSync} from "node:fs";
globalThis.fetch=async(url,options={})=>{
 if (options.headers.Authorization !== "Bearer local-fiction") throw Error("unexpected token");
 const method=options.method??"GET"; appendFileSync(${JSON.stringify(log)},method+" "+url+"\\n");
 if(method!=="GET") throw Error("dry run MUST NOT write");
 const u=new URL(url), p=u.pathname;
 if(u.origin!=="https://api.github.com") throw Error("unexpected host");
 const repo=${JSON.stringify(repo)}, branch=${JSON.stringify(branch)}, sha=${JSON.stringify(sha)};
 let val;
 if(p==="/repos/"+repo) val={full_name:repo,default_branch:branch};
 else if(p==="/repos/"+repo+"/git/ref/heads/"+branch) val={object:{sha}};
 else if(p==="/repos/"+repo+"/actions/workflows/quality.yml/runs") val={total_count:0,workflow_runs:[]};
 else throw Error("unexpected route "+p);
 return new Response(JSON.stringify(val),{status:200});
};
`);
  const path=write("event.json",JSON.stringify(opts.payload??{repository:{full_name:repo,default_branch:branch}}));
  const env={PATH:dir+":"+process.env.PATH,HOME:dir,RUNNER_TEMP:dir,GITHUB_API_URL:"https://api.github.com",GITHUB_SERVER_URL:"https://github.com",GITHUB_REPOSITORY:repo,GITHUB_REF:"refs/heads/"+branch,GITHUB_EVENT_NAME:"schedule",GITHUB_EVENT_PATH:path,GITHUB_OUTPUT:output,GITHUB_STEP_SUMMARY:summary,INPUT_PROFILE:JSON.stringify(profile),INPUT_TOKEN:"local-fiction","INPUT_WORKFLOW-NAME":"Nightly Quality",...opts.env};
  // Executable fixture stands in for the hosted runner's gh binary; records every invocation.
  const gh=write("gh",`#!/bin/sh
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
  const call=(kind)=>{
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
test("new default branch and custom workflow: actual Daily action entry defaults to a read-only plan",t=>{
 const f=fixture(t); const result=f.call("daily");
 assert.equal(result.status,0,result.stderr); assert.match(f.outputs(),/^decision=dry-run$/m);
 assert.match(f.log(),/actions\/workflows\/quality\.yml\/runs/);assert.doesNotMatch(f.log(),/POST/);
 const path=f.outputs().match(/^report-path=(.*)$/m)[1];
 const report=JSON.parse(readFileSync(path));assert.equal(report.mainRef,"trunk");assert.equal(report.workflow,"quality.yml");
 assert.match(f.summary(),/dry run/);assert.doesNotMatch(JSON.stringify(report),/local-fiction/);
});
test("tracker native entry reconciles from gh history without creating a label or issue in shadow mode",t=>{
 const f=fixture(t); const result=f.call("track-ci");
 assert.equal(result.status,0,result.stderr);assert.match(f.log(),/quality\.yml\/runs/);
 assert.doesNotMatch(f.log(),/(POST|PATCH| -f |\/labels\/)/);
 const path=f.outputs().match(/^report-path=(.*)$/m)[1];
 const report=JSON.parse(readFileSync(path));assert.equal(report.scope.branch,"trunk");assert.equal(report.scope.workflow,"Nightly Quality");
});
for (const [name,opts] of [
 ["missing writable runner report destination",{env:{GITHUB_OUTPUT:"", "INPUT_DRY-RUN":"false"}}],
 ["pull_request_target",{env:{GITHUB_EVENT_NAME:"pull_request_target"}}],
 ["manual non-default ref",{env:{GITHUB_REF:"refs/heads/dev","INPUT_DRY-RUN":"false",GITHUB_EVENT_NAME:"workflow_dispatch"}}],
 ["case-sensitive opt-in",{env:{"INPUT_DRY-RUN":"FALSE"}}],
 ["foreign event repository",{payload:{repository:{full_name:"other/foreign"}}}],
 ["non-GitHub service",{env:{GITHUB_API_URL:"https://example.test"}}],
 ["non-data profile",{env:{INPUT_PROFILE:JSON.stringify({...profile,script:"echo example"})}}],
]) test("native action refuses "+name+" without touching issues or dispatch",t=>{
 const f=fixture(t,opts);const result=f.call("daily");assert.equal(result.status,1);
 assert.doesNotMatch(f.log(),/POST|PATCH|\/actions\/workflows/);assert.equal(f.outputs(),"");
 assert.doesNotMatch(result.stderr,/local-fiction/);
});
