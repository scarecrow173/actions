// Shared GitHub.com runner boundary. Never evaluate code from monitored runs.
import { accessSync, constants, appendFileSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { createProof } from "./proof.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const repoPattern = /^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/;
export const textInput=(value: unknown, name: string, re: RegExp): string => {
  if (typeof value !== "string" || value.length>255 || !re.test(value)) throw new Error("Invalid "+name);
  return value;
};
const bool = (value: string): boolean => {
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error("dry-run must be true or false");
};
export const input=(env: NodeJS.ProcessEnv, name: string, def: string): string => env["INPUT_"+name.toUpperCase()] ?? def;
async function defaultBranch(repo: string, token: string, fetchImpl: typeof fetch): Promise<string> {
  const response=await fetchImpl("https://api.github.com/repos/"+repo,{headers:{Authorization:"Bearer "+token,Accept:"application/vnd.github+json"}, redirect:"error"});
  if (!response.ok) throw new Error("Unable to read repository metadata (HTTP "+response.status+")");
  const meta: unknown = await response.json();
  if (!isRecord(meta) || meta.full_name!==repo || typeof meta.default_branch!=="string" || !meta.default_branch || /[\x00-\x20\x7f]/.test(meta.default_branch)) throw new Error("Repository metadata does not match caller");
  return meta.default_branch;
}

async function context(modes: readonly string[], env: NodeJS.ProcessEnv) {
  const cfg: unknown = JSON.parse(input(env,"profile","null"));
  const proof=createProof(cfg);
  const workflow=proof.profile.workflowFile;
  const dryRun=bool(input(env,"dry-run","true"));
  const repo=textInput(env.GITHUB_REPOSITORY,"GITHUB_REPOSITORY",repoPattern);
  if (repo.split("/").some(x=>x==="."||x==="..")) throw new Error("Invalid GITHUB_REPOSITORY");
  if (env.GITHUB_API_URL!=="https://api.github.com" || env.GITHUB_SERVER_URL!=="https://github.com") throw new Error("Only GitHub.com is supported");
  const event=env.GITHUB_EVENT_NAME;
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
  const fetchImpl=fetch;
  const branch=await defaultBranch(repo,token,fetchImpl);
  if (env.GITHUB_REF!=="refs/heads/"+branch) throw new Error("Run these actions only from the default branch");
  return { env, proof, workflow, dryRun, repo, token, fetchImpl, branch, event, payload };
}
export type RunnerContext = Awaited<ReturnType<typeof context>>;
type ConfirmedRun = { id?: number | null; url?: string | null };
type Result = { decision: string | null; report: unknown; exitCode: number; confirmedRun?: ConfirmedRun | null };
function validDecision(decision: unknown): string {
  if (typeof decision!=="string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(decision)) throw new Error("Unexpected decision result");
  return decision;
}
function writableRunnerFile(file: string | undefined): string {
  if (!file || !isAbsolute(file) || /[\r\n]/.test(file) || !statSync(file).isFile()) throw new Error("Invalid runner metadata");
  accessSync(file, constants.W_OK);
  return file;
}
export async function main(modes: readonly string[], run: (context: RunnerContext) => Promise<Result>): Promise<void> {
  try {
    const tmp=process.env.RUNNER_TEMP;
    if (!tmp || !isAbsolute(tmp) || /[\r\n]/.test(tmp)) throw new Error("Missing or invalid runner temp directory");
    const outputFile = writableRunnerFile(process.env.GITHUB_OUTPUT);
    const summaryFile = writableRunnerFile(process.env.GITHUB_STEP_SUMMARY);
    const dir=mkdtempSync(join(tmp,"ci-control-"));
    const invocation = await context(modes, process.env);
    const { report, exitCode, confirmedRun: child, decision: rawDecision } = await run(invocation);
    const decision = validDecision(rawDecision);
    const { dryRun } = invocation;
    const path=join(dir,"report.json");
    writeFileSync(path,JSON.stringify(report,null,2)+"\n",{mode:0o600});
    appendFileSync(outputFile,"decision="+decision+"\nreport-path="+path+"\n");
    const canonical=child && typeof child.id==="number" && Number.isSafeInteger(child.id) && child.id>0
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
