import { execFile } from "node:child_process";
import { appendFileSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const shaPattern = /^[a-f0-9]{40}$/;
const trustedModes = new Set(["000000", "100644", "100755"]);
const maxFiles = 1_200;
const testFiles = /(?:^|\/)tests\/[^]*\.rs$|_test\.rs$/;
const excluded = /(?:^|\/)(?:fixtures?|goldens?)(?:\/|$)|\.(?:snap|golden|json|csv|wav)$/i;
const dataPointer = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\r?\n/;
const cfgTest = /^\s*#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]/;
const testAttr = /^\s*#\s*\[\s*test\s*\]/;
type Pair = { path: string; base?: string; head?: string };
type Change = { path: string; oldMode: string; newMode: string };
type Outcome = { skip: boolean; mode: "skip" | "adaptive" | "full" | "mq-full"; paths: string[] };
const full: Outcome = { skip: false, mode: "full", paths: [] };

function sourceCounts(path: string, source?: string) {
  const counts = { body: 0, test: 0, attributes: 0 };
  if (!path.endsWith(".rs") || excluded.test(path) || !source || dataPointer.test(source) || source.includes("\0")) return counts;
  const lines = source.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  let inTests = testFiles.test(path);
  for (const line of lines) {
    if (cfgTest.test(line)) inTests = true;
    if (inTests) {
      counts.test++;
      if (testAttr.test(line)) counts.attributes++;
    } else counts.body++;
  }
  return counts;
}
export function analyzeDiff(files: readonly Pair[], options: { override?: boolean } = {}) {
  let testLineDelta = 0;
  let sourceLineDelta = 0;
  let testCountDelta = 0;
  for (const file of files) {
    const before = sourceCounts(file.path, file.base);
    const after = sourceCounts(file.path, file.head);
    testLineDelta += after.test - before.test;
    sourceLineDelta += after.body - before.body;
    testCountDelta += after.attributes - before.attributes;
  }
  const warning = !options.override &&
    (testLineDelta > Math.max(400, sourceLineDelta * 1.2) || testCountDelta > 20);
  return { testLineDelta, sourceLineDelta, testCountDelta, warning };
}
function docs(path: string) {
  return /^(?:README|CHANGELOG|CONTRIBUTING)(?:\.[a-z]{2}(?:-[A-Za-z]{2})?)?\.md$/.test(path) ||
    (/^docs\/[^]+?\.(?:md|rst|adoc)$/.test(path) && !/(?:^|\/)(?:AGENTS|CLAUDE|SKILL)\.md$/.test(path));
}
function adaptive(path: string) {
  return /^crates\/[A-Za-z0-9_.-]+\/[^]+$/.test(path) &&
    !/(?:^|\/)(?:\.cargo|\.github|ci|tools)(?:\/|$)/.test(path) &&
    !/(?:^|\/)(?:Cargo\.lock|mise(?:\..+)?\.(?:toml|lock)|build\.rs)$/.test(path) &&
    /(?:Cargo\.toml|\.(?:rs|md|toml|json|wgsl|snap|golden|wav|c|h|cpp))$/.test(path);
}
export function classify(changes: readonly Change[]): Outcome {
  if (!changes.length) return full;
  const paths = changes.map(entry => entry.path);
  const plain = changes.every(entry => entry.oldMode !== "100755" && entry.newMode !== "100755");
  if (plain && paths.every(docs)) return { skip: true, mode: "skip", paths };
  return { skip: false, mode: paths.every(adaptive) ? "adaptive" : "full", paths };
}
function bytes(bytes: Buffer) {
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}
function safePath(path: string) {
  return Boolean(path) && path.length <= 4096 && !/[\x00-\x1f\x7f\\]/.test(path) &&
    path.split("/").every(segment => segment && segment !== "." && segment !== "..");
}
export function parseChanges(raw: Buffer): Change[] {
  if (!raw.length) return [];
  const pairs = bytes(raw).split("\0");
  if (pairs.pop() !== "" || pairs.length % 2 || pairs.length > maxFiles * 2) throw new Error("Invalid raw Git diff.");
  const changed: Change[] = [], seen = new Set<string>();
  for (let i = 0; i < pairs.length; i += 2) {
    const path = pairs[i + 1];
    const match = /^:(\d{6}) (\d{6}) [a-f0-9]+ [a-f0-9]+ [ADM]$/.exec(pairs[i]);
    if (!match || !trustedModes.has(match[1]) || !trustedModes.has(match[2]) || !safePath(path) || seen.has(path)) {
      throw new Error("Unsupported file mode, status or path.");
    }
    seen.add(path);
    changed.push({ path, oldMode: match[1], newMode: match[2] });
  }
  return changed;
}

function record(x: unknown): x is Record<string, unknown> {
  return Boolean(x) && typeof x === "object" && !Array.isArray(x);
}
function getSha(value: unknown) {
  if (typeof value !== "string" || !shaPattern.test(value)) throw new Error("Invalid event commit SHA.");
  return value;
}

function checkedPayload(env: NodeJS.ProcessEnv) {
  const path = env.GITHUB_EVENT_PATH;
  if (!path || statSync(path).size > 4 * 1024 * 1024) throw new Error("Invalid event payload.");
  const data: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!record(data) || !record(data.pull_request)) throw new Error("Missing pull request payload.");
  const { base, head, draft, labels, body } = data.pull_request;
  if (!record(base) || !record(head) || !record(base.repo) || !record(head.repo) || draft !== false ||
      !env.GITHUB_REPOSITORY || base.repo.full_name !== env.GITHUB_REPOSITORY ||
      head.repo.full_name !== env.GITHUB_REPOSITORY || !Number.isSafeInteger(data.number) ||
      env.GITHUB_REF !== "refs/pull/" + data.number + "/merge") throw new Error("Unexpected PR provenance.");
  const override = (Array.isArray(labels) && labels.some(item => record(item) && item.name === "allow-large-tests")) ||
    (typeof body === "string" && /^[ \t]*Test-Ratchet-Override:[ \t]*\S/m.test(body));
  return { base: getSha(base.sha), head: getSha(head.sha), merge: getSha(env.GITHUB_SHA), override };
}

function shallowGit(args: string[], timeout = 3_000) {
  const safeKeys = new Set(["PATH", "HOME", "SYSTEMROOT", "WINDIR", "USERPROFILE", "PATHEXT", "TEMP", "TMP", "TMPDIR"]);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => safeKeys.has(key.toUpperCase())));
  return exec("git", ["--literal-pathspecs", ...args], {
    env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
    encoding: "buffer", maxBuffer: 1024 * 1024, timeout, windowsHide: true,
  });
}

function report(outcome: Outcome) {
  const path = process.env.GITHUB_OUTPUT;
  if (!path) throw new Error("Not a GitHub Actions step.");
  appendFileSync(path, "skip=" + String(outcome.skip) + "\nmode=" + outcome.mode +
    "\nchanged_files=" + JSON.stringify(outcome.paths) + "\n");
}

function metrics(result: ReturnType<typeof analyzeDiff>) {
  if (!result.warning) return;
  const msg = "Test growth is large (net " + result.testLineDelta + " lines / " + result.testCountDelta +
    " tests). Keep verification; prefer shared fixtures or table-driven cases. For justified growth use Test-Ratchet-Override: <reason>.";
  console.log("::warning::" + msg);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try { appendFileSync(process.env.GITHUB_STEP_SUMMARY, "### PR test growth advisory\n\n" + msg + "\n"); }
    catch { console.log("::warning::Could not append the test growth advisory to the summary."); }
  }
}

async function main() {
  if (process.env.GITHUB_EVENT_NAME === "merge_group") {
    report({ skip: false, mode: "mq-full", paths: [] });
    return;
  }
  const env = process.env;
  if (env.GITHUB_EVENT_NAME !== "pull_request") { report(full); return; }
  try {
    if (!env.GITHUB_WORKSPACE || realpathSync(env.GITHUB_WORKSPACE) !== realpathSync(process.cwd())) {
      throw new Error("Unexpected checkout location.");
    }
    const { base, head, merge, override } = checkedPayload(env);
    const actual = (await shallowGit(["rev-list", "--parents", "-n", "1", "HEAD"])).stdout;
    if (bytes(actual).trim() !== [merge, base, head].join(" ")) throw new Error("Checked merge parents differ.");
    const { stdout } = await shallowGit(["diff", "--raw", "-z", "--no-renames", "--no-ext-diff", base, merge, "--"]);
    const changes = parseChanges(stdout);
    report(classify(changes));
    if (override) return;
    try {
      const candidates = changes.filter(({ path }) => path.endsWith(".rs") && !excluded.test(path));
      if (candidates.length > 64) throw new Error("Test growth analysis budget exceeded.");
      const pairs: Pair[] = [];
      const deadline = Date.now() + 3_000;
      for (const { path, oldMode, newMode } of candidates) {
        const show = async (rev: string) => {
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw new Error("Test growth advisory timed out.");
          return bytes((await shallowGit(["show", rev + ":" + path], remaining)).stdout);
        };
        const [old, next] = await Promise.all([
          oldMode === "000000" ? undefined : show(base),
          newMode === "000000" ? undefined : show(merge),
        ]);
        pairs.push({ path, base: old, head: next });
      }
      metrics(analyzeDiff(pairs));
    } catch {
      console.log("::warning::Test growth advisory could not be calculated; the selected verification still runs.");
    }
  } catch {
    console.log("::warning::PR diff or merge provenance could not be verified; using Full verification.");
    report(full);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
