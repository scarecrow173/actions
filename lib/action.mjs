// Trusted runner boundary. Repository code/artifacts from the monitored run are never loaded.
import { accessSync, constants, appendFileSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { execFileSync } from "node:child_process";
import { createProof } from "./proof.mjs";
import { createGitHubClient, execute } from "./daily.mjs";
import { makeGhClient, run } from "./tracker.mjs";

const repoPattern = /^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/;
const textInput=(value, name, re) => {
  if (typeof value !== "string" || value.length>255 || !re.test(value)) throw new Error("Invalid "+name);
  return value;
};
const bool = value => {
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error("dry-run must be true or false");
};
const input=(env,name,def) => env["INPUT_"+name.toUpperCase()] ?? def;
function allowedEvents(raw) {
  const events = raw.split(",").map(x=>x.trim());
  const supported = ["workflow_dispatch","schedule","push"];
  if (!events.length || events.some(x=>!supported.includes(x)) || new Set(events).size !== events.length) throw new Error("Invalid allowed-events");
  return events;
}
async function defaultBranch(repo, token, fetchImpl) {
  const response=await fetchImpl("https://api.github.com/repos/"+repo,{headers:{Authorization:"Bearer "+token,Accept:"application/vnd.github+json"}, redirect:"error"});
  if (!response.ok) throw new Error("Unable to read repository metadata (HTTP "+response.status+")");
  const meta=await response.json();
  if (meta.full_name!==repo || typeof meta.default_branch!=="string" || !meta.default_branch || /[\x00-\x20\x7f]/.test(meta.default_branch)) throw new Error("Repository metadata does not match caller");
  return meta.default_branch;
}

export async function runAction(kind, env=process.env, deps={}) {
  if (!["daily","track-ci"].includes(kind)) throw new Error("Unknown action");
  const cfg=JSON.parse(input(env,"profile","null"));
  const proof=createProof(cfg);
  const workflow=proof.profile.workflowFile;
  const dryRun=bool(input(env,"dry-run","true"));
  const repo=textInput(env.GITHUB_REPOSITORY,"GITHUB_REPOSITORY",repoPattern);
  if (repo.split("/").some(x=>x==="."||x==="..")) throw new Error("Invalid GITHUB_REPOSITORY");
  if (env.GITHUB_API_URL!=="https://api.github.com" || env.GITHUB_SERVER_URL!=="https://github.com") throw new Error("Only GitHub.com is supported");
  const event=env.GITHUB_EVENT_NAME;
  const modes=kind==="daily"?["schedule","workflow_dispatch"]:["workflow_run","schedule","workflow_dispatch"];
  if (!modes.includes(event)) throw new Error("Unsupported caller event");
  const payload=JSON.parse(readFileSync(env.GITHUB_EVENT_PATH,"utf8"));
  if (payload.repository != null && payload.repository.full_name!==repo) throw new Error("Event repository mismatch");
  const token=input(env,"token","");
  if (!token) throw new Error("Missing GitHub token");
  const fetchImpl=deps.fetchImpl??fetch;
  const branch=await defaultBranch(repo,token,fetchImpl);
  if (env.GITHUB_REF!=="refs/heads/"+branch) throw new Error("Run these actions only from the default branch");
  let report,decision,exitCode=0;
  if (kind==="daily") {
    const raw=input(env,"max-auto-dispatches","2");
    if (!/^(?:[0-9]|1[0-9]|20)$/.test(raw)) throw new Error("Invalid max-auto-dispatches");
    const client=(deps.dailyClient??createGitHubClient)({repo,token,proof,fetchImpl});
    const r=await execute({repo,client,proof,workflow,mainRef:branch,mode:"single",dryRun,expectedShaInput:textInput(input(env,"expected-sha-input","expected_sha"),"expected-sha-input",/^[A-Za-z0-9_-]+$/),maxAutoDispatches:Number(raw),maxPages:10,maxRechecks:2,autoActors:["github-actions[bot]"],confirmTimeoutMs:120000,confirmIntervalMs:15000,sleep:ms=>new Promise(r=>setTimeout(r,ms)),now:()=>new Date().toISOString()});
    report=r.report; exitCode=r.exitCode; decision=report.decision??report.outcome;
  } else {
    const workflowName=textInput(input(env,"workflow-name",""),"workflow-name",/^[^\x00-\x1f\x7f]+$/);
    const label=textInput(input(env,"issue-label","ci-failure"),"issue-label",/^[A-Za-z0-9][A-Za-z0-9._ -]{0,49}$/);
    const subject=input(env,"issue-subject","");
    const scope={repo,workflow:workflowName,workflowFile:workflow,branch,label,...(subject?{title:textInput(subject,"issue-subject",/^[^\x00-\x1f\x7f`|]{1,60}$/)}:{}),allowedEvents:allowedEvents(input(env,"allowed-events","workflow_dispatch,push"))};
    const execFile=(file,args,options={})=>execFileSync(file,args,{...options,env:{PATH:env.PATH,HOME:env.HOME,GH_HOST:"github.com",GH_TOKEN:token,GH_PROMPT_DISABLED:"1",NO_COLOR:"1"}});
    const client=(deps.trackerClient??makeGhClient)({repo,proof,execFile});
    report=await run({payload:event==="workflow_run"?payload:null,client,scope,proof,reconcile:event!=="workflow_run",dryRun});
    decision=report.effective?.kind??"ignored";
  }
  if (typeof decision!=="string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(decision)) throw new Error("Unexpected decision result");
  return {report,decision,exitCode,dryRun};
}
export async function main(kind) {
  try {
    const tmp=process.env.RUNNER_TEMP;
    if (!tmp || !isAbsolute(tmp) || /[\r\n]/.test(tmp)) throw new Error("Missing or invalid runner temp directory");
    for (const file of [process.env.GITHUB_OUTPUT,process.env.GITHUB_STEP_SUMMARY]) {
      if (!file || !isAbsolute(file) || /[\r\n]/.test(file) || !statSync(file).isFile()) throw new Error("Invalid runner metadata");
      accessSync(file,constants.W_OK);
    }
    const dir=mkdtempSync(join(tmp,"ci-control-"));
    const {report,decision,exitCode,dryRun}=await runAction(kind);
    const path=join(dir,"report.json");
    writeFileSync(path,JSON.stringify(report,null,2)+"\n",{mode:0o600});
    appendFileSync(process.env.GITHUB_OUTPUT,"decision="+decision+"\nreport-path="+path+"\n");
    const child=kind==="daily"?report.dispatch?.confirmedRun:null;
    const canonical=child && Number.isSafeInteger(child.id) && child.id>0
      ? "https://github.com/"+process.env.GITHUB_REPOSITORY+"/actions/runs/"+child.id : null;
    const link=canonical && child.url===canonical ? "\n[Dispatched workflow run #"+child.id+"]("+canonical+") (not a pass verdict).\n" : "";
    appendFileSync(process.env.GITHUB_STEP_SUMMARY,"CI control decision: **"+decision+"** ("+(dryRun?"dry run":"live")+")\n"+link);
    process.exitCode=exitCode;
  } catch (err) {
    // API/CLI errors may include arbitrary API data. Do not print raw payload/arguments or credentials.
    const msg=String(err?.message??"").split("\n")[0];
    const safe=/^(?:Unsupported caller event|Invalid [a-zA-Z0-9_-]+|Run these actions only from the default branch|Event repository mismatch|Missing GitHub token|Only GitHub.com is supported|Unable to read repository metadata \(HTTP [0-9]{3}\)|Repository metadata does not match caller|dry-run must be true or false|Unexpected decision result|Missing or invalid runner temp directory)$/.test(msg);
    console.error("CI control action failed: "+(safe?msg:"invalid configuration or unverified CI history"));
    process.exitCode=1;
  }
}
