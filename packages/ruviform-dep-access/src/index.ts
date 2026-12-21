import { execFile } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { parse } from "smol-toml";

const exec = promisify(execFile);
const httpsRepo = "https://github.com/scarecrow173/ruviform.git";
const sshRepo = "git@github.com:scarecrow173/ruviform.git";
const approved = new Map([
  ["scarecrow173/audio-lens", new Set(["verify", "verify-macos", "gpui-verify", "gpui-verify-macos"])],
  ["scarecrow173/synvelis", new Set(["verify", "verify-macos", "rt-verify", "gw10-verify", "gw10-verify-macos", "msrv-verify", "dep-guard"])],
]);
const clientKeys = new Set([
  "PATH", "HOME", "LANG", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE",
  "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR", "RUNNER_TRACKING_ID",
]);
type Cleanup = { directory: string; configSlot: number; added: boolean; oldCargoCli: string };

function fail(msg: string): never { throw new Error(msg); }
function record(x: unknown): x is Record<string, unknown> {
  return Boolean(x) && typeof x === "object" && !Array.isArray(x);
}
function ruviformUrl(value: unknown) {
  if (typeof value !== "string") return;
  let url: URL;
  try { url = new URL(value.replace(/^git\+/, "")); } catch { return; }
  if (url.hostname.toLowerCase() === "github.com" && /^\/scarecrow173\/ruviform(?:\.git)?\/?$/i.test(url.pathname)) return url;
}
function requireCanonical(url: URL) {
  if (url.protocol !== "https:" || url.username || url.password || url.port) {
    fail("Ruviform dependency must use its canonical public HTTPS source.");
  }
}

export function resolvedRevision(manifest: string, lockfile: string): string {
  const manifestDoc: unknown = parse(manifest);
  const lock: unknown = parse(lockfile);
  const visit = (object: unknown): void => {
    if (Array.isArray(object)) { for (const item of object) visit(item); return; }
    if (!record(object)) return;
    const url = ruviformUrl(object.git);
    if (url) {
      requireCanonical(url);
      if (Object.hasOwn(object, "branch") || Object.hasOwn(object, "rev") ||
          url.searchParams.has("branch") || url.searchParams.has("rev")) {
        fail("Do not set a Ruviform branch or rev in Cargo.toml; Cargo.lock is authoritative.");
      }
    }
    for (const item of Object.values(object)) visit(item);
  };
  visit(manifestDoc);
  if (!record(lock) || !Array.isArray(lock.package)) fail("Cargo.lock has no package inventory.");
  const shas = new Set<string>();
  for (const item of lock.package) {
    if (!record(item)) fail("Cargo.lock has an invalid package entry.");
    const url = ruviformUrl(item.source);
    if (!url) continue;
    requireCanonical(url);
    if (typeof item.source !== "string" || !item.source.startsWith("git+") ||
        url.searchParams.has("rev") || url.searchParams.has("branch") ||
        !/^#[0-9a-f]{40}$/.test(url.hash)) {
      fail("Cargo.lock contains an invalid Ruviform source or revision.");
    }
    shas.add(url.hash.slice(1));
  }
  if (shas.size !== 1) fail("Cargo.lock must resolve every Ruviform dependency to one commit.");
  return [...shas][0];
}

export function knownHosts(meta: unknown): string {
  if (!record(meta) || !Array.isArray(meta.ssh_keys)) fail("GitHub did not return public SSH host keys.");
  const keys = meta.ssh_keys.filter((key): key is string => typeof key === "string" &&
    /^(?:ssh-ed25519|ecdsa-sha2-nistp256|ssh-rsa) [A-Za-z0-9+/]{20,2400}={0,2}$/.test(key));
  if (!keys.length) fail("GitHub returned no supported SSH host keys.");
  return [...new Set(keys)].map(key => "github.com " + key).join("\n") + "\n";
}

export function canUseDeployKey(env: NodeJS.ProcessEnv): boolean {
  const repo = env.GITHUB_REPOSITORY ?? "";
  return env.GITHUB_EVENT_NAME === "workflow_dispatch" && env.GITHUB_REF === "refs/heads/main" &&
    env.GITHUB_WORKFLOW_REF === repo + "/.github/workflows/ci.yml@refs/heads/main" &&
    approved.get(repo)?.has(env.GITHUB_JOB ?? "") === true;
}

function commandFile(name: "GITHUB_ENV" | "GITHUB_OUTPUT" | "GITHUB_STATE", key: string, value: string) {
  const file = process.env[name];
  if (!file || /[\r\n\x00]/.test(value)) fail("Invalid GitHub command file or value.");
  appendFileSync(file, key + "=" + value + "\n");
}

function runnerEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(source).filter(([key]) => clientKeys.has(key.toUpperCase())));
}

export function createGitProbeEnv(cwd: string, parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  // Git for Windows rejects Node's Windows null-device path as a Git config.
  const config = join(cwd, "empty.gitconfig");
  writeFileSync(config, "", { flag: "wx", mode: 0o600 });
  return {
    ...runnerEnv(parent), HOME: cwd, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0", GIT_CEILING_DIRECTORIES: dirname(cwd),
  };
}

type ProbeFailure = "git-config" | "git-start" | "git-timeout" | "git-tls" | "git-dns" | "git-auth" | "git-host-key" | "git-exit";
class GitProbeError extends Error {
  readonly kind: ProbeFailure;
  constructor(kind: ProbeFailure) {
    super(kind);
    this.kind = kind;
  }
}
function gitFailureKind(value: unknown): ProbeFailure {
  if (!record(value)) return "git-exit";
  if (["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(String(value.code ?? ""))) return "git-start";
  if (value.killed === true || value.code === "ETIMEDOUT") return "git-timeout";
  const log = typeof value.stderr === "string" ? value.stderr : "";
  // The child may embed paths, URL credentials or control sequences in errors.
  // Only a fixed category can leave this function, never the child's text.
  if (/bad config line|unable to (?:read|parse) config|(?:could not (?:open|read)|unable to access)[^\r\n]*(?:empty\.gitconfig|\\\.\\nul)/i.test(log)) return "git-config";
  if (/certificate|SSL connect error|schannel/i.test(log)) return "git-tls";
  if (/Could not resolve (?:host|proxy)/i.test(log)) return "git-dns";
  if (/host key verification failed|remote host identification has changed/i.test(log)) return "git-host-key";
  if (/authentication failed|could not read username|permission denied \(publickey\)|returned error: (?:401|403)/i.test(log)) return "git-auth";
  return "git-exit";
}

async function probe(uri: string, cwd: string, ssh?: string) {
  let env: NodeJS.ProcessEnv;
  try { env = createGitProbeEnv(cwd); }
  catch { throw new GitProbeError("git-config"); }
  if (ssh) env.GIT_SSH_COMMAND = ssh;
  try {
    await exec("git", ["-c", "credential.helper=", "ls-remote", "--exit-code", uri, "HEAD"], {
      cwd, env, timeout: 20_000, windowsHide: true, maxBuffer: 256 * 1024,
    });
  } catch (error) { throw new GitProbeError(gitFailureKind(error)); }
}
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
async function sshPath(path: string): Promise<string> {
  if (process.platform !== "win32") return path;
  try {
    const { stdout } = await exec("cygpath", ["-m", path], {
      env: runnerEnv(), encoding: "utf8", timeout: 2_000, windowsHide: true, maxBuffer: 8192,
    });
    const converted = stdout.trim();
    if (/^[A-Za-z]:\/[^\r\n]+$/.test(converted)) return converted;
  } catch {}
  return path.replaceAll("\\", "/");
}

function saveState(value: Cleanup) { commandFile("GITHUB_STATE", "dep_access_cleanup", JSON.stringify(value)); }

async function main() {
  commandFile("GITHUB_STATE", "dep_access_post", "true");
  const { env } = process;
  const key = env.INPUT_DEPLOY_KEY?.trim() ?? "";
  const verify = env.INPUT_VERIFY_LOCKFILE ?? "true";
  if (verify !== "true" && verify !== "false") fail("Invalid verify_lockfile input.");
  if (key && !canUseDeployKey(env)) fail("A Ruviform deploy key is allowed only in approved main Full CI.");
  if (verify === "true") {
    try {
      const workspace = env.GITHUB_WORKSPACE ?? process.cwd();
      if (!isAbsolute(workspace) || realpathSync(workspace) !== realpathSync(process.cwd())) {
        fail("The dependency action must run from the verified checkout.");
      }
      const read = (name: string) => {
        const file = join(workspace, name);
        if (dirname(realpathSync(file)) !== realpathSync(workspace) || statSync(file).size > 16 * 1024 * 1024) {
          fail("Cargo input must be a bounded file inside the verified checkout.");
        }
        return readFileSync(file, "utf8");
      };
      commandFile("GITHUB_OUTPUT", "resolved_sha", resolvedRevision(read("Cargo.toml"), read("Cargo.lock")));
    } catch (error) {
      if (error instanceof Error && /^(Cargo|Ruviform|Do not set|The dependency)/.test(error.message)) throw error;
      fail("Unable to parse the checked-out Cargo manifest and lockfile.");
    }
  }
  const temp = env.RUNNER_TEMP;
  if (!temp || !isAbsolute(temp)) fail("A trusted runner temporary directory is required.");
  if (!key) {
    const isolated = mkdtempSync(join(temp, "ruviform-anonymous-"));
    try { await probe(httpsRepo, isolated); }
    catch (error) {
      const kind = error instanceof GitProbeError ? error.kind : "git-exit";
      fail("Anonymous Ruviform access failed; no other authentication was attempted. (" + kind + ")");
    }
    finally { rmSync(isolated, { recursive: true, force: true }); }
    commandFile("GITHUB_OUTPUT", "mode", "anonymous");
    return;
  }
  const rawSlot = env.GIT_CONFIG_COUNT ?? "0";
  const oldCargoCli = env.CARGO_NET_GIT_FETCH_WITH_CLI ?? "";
  if (!/^(?:0|[1-9][0-9]?)$/.test(rawSlot) || !/^(?:true|false)?$/.test(oldCargoCli) || env.GIT_SSH_COMMAND) {
    fail("Refusing to overwrite existing SSH access configuration.");
  }
  const state: Cleanup = { directory: mkdtempSync(join(temp, "ruviform-dep-")), configSlot: Number(rawSlot), added: false, oldCargoCli };
  saveState(state);
  try {
    const keyFile = join(state.directory, "key");
    const hostsFile = join(state.directory, "known_hosts");
    writeFileSync(keyFile, "", { mode: 0o600 });
    if (process.platform === "win32") {
      const opts = { env: runnerEnv(), encoding: "utf8" as const, timeout: 5_000, windowsHide: true };
      const { stdout } = await exec("whoami", ["/user", "/fo", "csv", "/nh"], opts);
      const sid = stdout.match(/\bS-1-\d+(?:-\d+)+\b/)?.[0];
      if (!sid) fail("Cannot identify the Windows runner account.");
      await exec("icacls", [keyFile, "/inheritance:r", "/grant:r", "*" + sid + ":(M)"], opts);
    }
    writeFileSync(keyFile, key + "\n");
    const meta = await fetch("https://api.github.com/meta", { redirect: "error", signal: AbortSignal.timeout(10_000) });
    if (!meta.ok) fail("GitHub host key request failed.");
    writeFileSync(hostsFile, knownHosts(await meta.json()), { mode: 0o600 });
    const ssh = "ssh -F none -i " + quote(await sshPath(keyFile)) +
      " -o BatchMode=yes -o IdentitiesOnly=yes -o IdentityAgent=none -o StrictHostKeyChecking=yes -o GlobalKnownHostsFile=none -o UserKnownHostsFile=" +
      quote(await sshPath(hostsFile));
    await probe(sshRepo, state.directory, ssh);
    state.added = true;
    saveState(state);
    const slot = state.configSlot;
    commandFile("GITHUB_ENV", "GIT_CONFIG_KEY_" + slot, "url.git@github.com:scarecrow173/ruviform.git.insteadOf");
    commandFile("GITHUB_ENV", "GIT_CONFIG_VALUE_" + slot, httpsRepo);
    commandFile("GITHUB_ENV", "GIT_CONFIG_COUNT", String(slot + 1));
    commandFile("GITHUB_ENV", "GIT_SSH_COMMAND", ssh);
    commandFile("GITHUB_ENV", "CARGO_NET_GIT_FETCH_WITH_CLI", "true");
    commandFile("GITHUB_OUTPUT", "mode", "deploy_key");
  } catch (error) {
    rmSync(state.directory, { recursive: true, force: true });
    const kind = error instanceof GitProbeError ? error.kind : "ssh-setup";
    fail("Ruviform access with the supplied deploy key failed; anonymous access was not attempted. (" + kind + ")");
  }
}

async function post() {
  if (!process.env.STATE_dep_access_cleanup) return;
  const state = JSON.parse(process.env.STATE_dep_access_cleanup) as Cleanup;
  if (!state || !isAbsolute(state.directory ?? "") ||
      dirname(state.directory) !== resolve(process.env.RUNNER_TEMP ?? "") ||
      !basename(state.directory).startsWith("ruviform-dep-") ||
      !Number.isInteger(state.configSlot) || state.configSlot < 0 || state.configSlot > 99 ||
      !/^(?:true|false)?$/.test(state.oldCargoCli)) fail("Invalid temporary Ruviform access state.");
  try {
    if (state.added) {
      commandFile("GITHUB_ENV", "GIT_CONFIG_COUNT", String(state.configSlot));
      commandFile("GITHUB_ENV", "GIT_CONFIG_KEY_" + state.configSlot, "");
      commandFile("GITHUB_ENV", "GIT_CONFIG_VALUE_" + state.configSlot, "");
      commandFile("GITHUB_ENV", "GIT_SSH_COMMAND", "");
      commandFile("GITHUB_ENV", "CARGO_NET_GIT_FETCH_WITH_CLI", state.oldCargoCli);
    }
  } finally {
    rmSync(state.directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { if (process.env.STATE_dep_access_post === "true") await post(); else await main(); }
  catch (error) {
    const reason = error instanceof Error && /^(?:A Ruviform|Anonymous|Cargo|Ruviform|Invalid verify|Unable to parse|Refusing)/.test(error.message)
      ? error.message : "Ruviform dependency access or cleanup failed.";
    console.error("::error::" + reason);
    process.exitCode = 1;
  }
}
