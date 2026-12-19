// Trusted runner boundary. Repository code/artifacts from the monitored run are never loaded.
import { accessSync, constants, appendFileSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { createProof } from "./proof.js";
import { createGitHubClient, execute } from "./daily.js";
import { makeGhClient, run } from "./tracker.js";

type ActionKind = "daily" | "track-ci";
interface ActionDeps {
  fetchImpl?: typeof fetch;
  dailyClient?: typeof createGitHubClient;
  trackerClient?: typeof makeGhClient;
}
type DailyReport = Awaited<ReturnType<typeof execute>>["report"];
type TrackerReport = Awaited<ReturnType<typeof run>>;
type ActionResult = {
  decision: string;
  exitCode: number;
  dryRun: boolean;
} & (
  | { kind: "daily"; report: DailyReport }
  | { kind: "track-ci"; report: TrackerReport }
);
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const repoPattern = /^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/;
const textInput=(value: unknown, name: string, re: RegExp): string => {
  if (typeof value !== "string" || value.length>255 || !re.test(value)) throw new Error("Invalid "+name);
  return value;
};
const bool = (value: string): boolean => {
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error("dry-run must be true or false");
};
const input=(env: NodeJS.ProcessEnv, name: string, def: string): string => env["INPUT_"+name.toUpperCase()] ?? def;
function allowedEvents(raw: string): string[] {
  const events = raw.split(",").map(x=>x.trim());
  const supported = ["workflow_dispatch","schedule","push"];
  if (!events.length || events.some(x=>!supported.includes(x)) || new Set(events).size !== events.length) throw new Error("Invalid allowed-events");
  return events;
}
async function defaultBranch(repo: string, token: string, fetchImpl: typeof fetch): Promise<string> {
  const response=await fetchImpl("https://api.github.com/repos/"+repo,{headers:{Authorization:"Bearer "+token,Accept:"application/vnd.github+json"}, redirect:"error"});
  if (!response.ok) throw new Error("Unable to read repository metadata (HTTP "+response.status+")");
  const meta: unknown = await response.json();
  if (!isRecord(meta) || meta.full_name!==repo || typeof meta.default_branch!=="string" || !meta.default_branch || /[\x00-\x20\x7f]/.test(meta.default_branch)) throw new Error("Repository metadata does not match caller");
  return meta.default_branch;
}

export async function runAction(kind: ActionKind, env: NodeJS.ProcessEnv = process.env, deps: ActionDeps = {}): Promise<ActionResult> {
  if (!["daily","track-ci"].includes(kind)) throw new Error("Unknown action");
  const cfg: unknown = JSON.parse(input(env,"profile","null"));
  const proof=createProof(cfg);
  const workflow=proof.profile.workflowFile;
  const dryRun=bool(input(env,"dry-run","true"));
  const repo=textInput(env.GITHUB_REPOSITORY,"GITHUB_REPOSITORY",repoPattern);
  if (repo.split("/").some(x=>x==="."||x==="..")) throw new Error("Invalid GITHUB_REPOSITORY");
  if (env.GITHUB_API_URL!=="https://api.github.com" || env.GITHUB_SERVER_URL!=="https://github.com") throw new Error("Only GitHub.com is supported");
  const event=env.GITHUB_EVENT_NAME;
  const modes=kind==="daily"?["schedule","workflow_dispatch"]:["workflow_run","schedule","workflow_dispatch"];
  if (event === undefined || !modes.includes(event)) throw new Error("Unsupported caller event");
  const eventPath = env.GITHUB_EVENT_PATH;
  if (eventPath === undefined) throw new Error("Missing event payload file");
  const payload: unknown = JSON.parse(readFileSync(eventPath, "utf8"));
  if (!isRecord(payload) || (payload.repository != null
    && (!isRecord(payload.repository) || payload.repository.full_name !== repo))) {
    throw new Error("Event repository mismatch");
  }
  const token=input(env,"token","");
  if (!token) throw new Error("Missing GitHub token");
  const fetchImpl=deps.fetchImpl??fetch;
  const branch=await defaultBranch(repo,token,fetchImpl);
  if (env.GITHUB_REF!=="refs/heads/"+branch) throw new Error("Run these actions only from the default branch");
  if (kind==="daily") {
    const raw=input(env,"max-auto-dispatches","2");
    if (!/^(?:[0-9]|1[0-9]|20)$/.test(raw)) throw new Error("Invalid max-auto-dispatches");
    const client=(deps.dailyClient??createGitHubClient)({repo,token,proof,fetchImpl});
    const r=await execute({repo,client,proof,workflow,mainRef:branch,dryRun,expectedShaInput:textInput(input(env,"expected-sha-input","expected_sha"),"expected-sha-input",/^[A-Za-z0-9_-]+$/),maxAutoDispatches:Number(raw),maxPages:10,maxRechecks:2,autoActors:["github-actions[bot]"],confirmTimeoutMs:120000,confirmIntervalMs:15000,sleep:ms=>new Promise(r=>setTimeout(r,ms)),now:()=>new Date().toISOString()});
    return {kind, report: r.report, exitCode: r.exitCode, decision: validDecision(r.report.outcome), dryRun};
  } else {
    const workflowName=textInput(input(env,"workflow-name",""),"workflow-name",/^[^\x00-\x1f\x7f]+$/);
    const label=textInput(input(env,"issue-label","ci-failure"),"issue-label",/^[A-Za-z0-9][A-Za-z0-9._ -]{0,49}$/);
    const subject=input(env,"issue-subject","");
    const scope={repo,workflow:workflowName,workflowFile:workflow,branch,label,...(subject?{title:textInput(subject,"issue-subject",/^[^\x00-\x1f\x7f`|]{1,60}$/)}:{}),allowedEvents:allowedEvents(input(env,"allowed-events","workflow_dispatch,push"))};
    const execFile=(file: string, args: string[], options: ExecFileSyncOptionsWithStringEncoding)=>execFileSync(file,args,{...options,env:{PATH:env.PATH,HOME:env.HOME,GH_HOST:"github.com",GH_TOKEN:token,GH_PROMPT_DISABLED:"1",NO_COLOR:"1"}});
    const client=(deps.trackerClient??makeGhClient)({repo,proof,execFile});
    const report = await run({payload:event==="workflow_run"?payload:null,client,scope,proof,reconcile:event!=="workflow_run",dryRun});
    return {kind, report, exitCode: 0, decision: validDecision(report.effective?.kind??"ignored"), dryRun};
  }
}
function validDecision(decision: unknown): string {
  if (typeof decision!=="string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(decision)) throw new Error("Unexpected decision result");
  return decision;
}
function writableRunnerFile(file: string | undefined): string {
  if (!file || !isAbsolute(file) || /[\r\n]/.test(file) || !statSync(file).isFile()) throw new Error("Invalid runner metadata");
  accessSync(file, constants.W_OK);
  return file;
}
export async function main(kind: ActionKind): Promise<void> {
  try {
    const tmp=process.env.RUNNER_TEMP;
    if (!tmp || !isAbsolute(tmp) || /[\r\n]/.test(tmp)) throw new Error("Missing or invalid runner temp directory");
    const outputFile = writableRunnerFile(process.env.GITHUB_OUTPUT);
    const summaryFile = writableRunnerFile(process.env.GITHUB_STEP_SUMMARY);
    const dir=mkdtempSync(join(tmp,"ci-control-"));
    const result = await runAction(kind);
    const {report,decision,exitCode,dryRun} = result;
    const path=join(dir,"report.json");
    writeFileSync(path,JSON.stringify(report,null,2)+"\n",{mode:0o600});
    appendFileSync(outputFile,"decision="+decision+"\nreport-path="+path+"\n");
    const child=result.kind==="daily"?result.report.dispatch?.confirmedRun:null;
    const canonical=child && Number.isSafeInteger(child.id) && child.id>0
      ? "https://github.com/"+process.env.GITHUB_REPOSITORY+"/actions/runs/"+child.id : null;
    const link=canonical && child && child.url===canonical ? "\n[Dispatched workflow run #"+child.id+"]("+canonical+") (not a pass verdict).\n" : "";
    appendFileSync(summaryFile,"CI control decision: **"+decision+"** ("+(dryRun?"dry run":"live")+")\n"+link);
    process.exitCode=exitCode;
  } catch (err) {
    // API/CLI errors may include arbitrary API data. Do not print raw payload/arguments or credentials.
    const msg=(err instanceof Error ? err.message : "").split("\n", 1)[0] ?? "";
    const safe=/^(?:Unsupported caller event|Invalid [a-zA-Z0-9_-]+|Run these actions only from the default branch|Event repository mismatch|Missing GitHub token|Only GitHub.com is supported|Unable to read repository metadata \(HTTP [0-9]{3}\)|Repository metadata does not match caller|dry-run must be true or false|Unexpected decision result|Missing or invalid runner temp directory)$/.test(msg);
    console.error("CI control action failed: "+(safe?msg:"invalid configuration or unverified CI history"));
    process.exitCode=1;
  }
}
