import { execFile, spawn } from "node:child_process";
import { appendFileSync, accessSync, constants, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const env = process.env;
const events = new Set(["pull_request", "merge_group", "workflow_dispatch", "schedule", "push"]);
const runnerOS = new Set(["Linux", "Windows", "macOS"]);
const clientKeys = new Set([
  "APPDATA", "COMSPEC", "HOME", "LANG", "LC_ALL", "LOCALAPPDATA", "PATH", "PATHEXT", "RUNNER_TRACKING_ID",
  "SYSTEMDRIVE", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR", "USERPROFILE", "WINDIR", "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR",
]);
type CacheMode = "local" | "remote-read-only" | "remote-read-write";
type Session = { binary: string; dir: string; port: number; mode?: CacheMode };
type Stats = { cache_location?: string; effective_cache_mode?: string; stats?: { cache_writes?: number; cache_hits?: unknown; cache_misses?: unknown } };

function commandFile(key: "GITHUB_ENV" | "GITHUB_STATE" | "GITHUB_OUTPUT", name: string, value: string) {
  const file = env[key];
  if (!file || /[\r\n]/.test(value)) throw new Error("Invalid GitHub command file or value");
  appendFileSync(file, name + "=" + value + "\n", { encoding: "utf8" });
}

function safePath(path: string) {
  return isAbsolute(path) && !/[\x00-\x1f\x7f]/.test(path);
}

function warning(message: string) { console.log("::warning::" + message); }

function canWrite() {
  return env.GITHUB_EVENT_NAME === "workflow_dispatch" && env.GITHUB_REF === "refs/heads/main" &&
    Boolean(env.GITHUB_REPOSITORY) &&
    env.GITHUB_WORKFLOW_REF === env.GITHUB_REPOSITORY + "/.github/workflows/ci.yml@refs/heads/main" &&
    (env.GITHUB_JOB === "verify" || env.GITHUB_JOB === "verify-macos");
}

function cleanEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => clientKeys.has(key.toUpperCase())));
}

function sessionEnv(current: Session): NodeJS.ProcessEnv {
  return {
    ...cleanEnv(), SCCACHE_CONF: join(current.dir, "sccache.toml"),
    SCCACHE_DIR: join(current.dir, "cache"), SCCACHE_SERVER_PORT: String(current.port),
  };
}

function expected(stats: Stats, mode: CacheMode) {
  if (mode === "local") return /^Local disk:/i.test(stats.cache_location ?? "");
  return /^ghac(?:,|$)/i.test(stats.cache_location ?? "") &&
    stats.effective_cache_mode === (mode === "remote-read-only" ? "ReadOnly" : "ReadWrite");
}

async function stats(current: Session): Promise<Stats> {
  const result = await exec(current.binary, ["--show-stats", "--stats-format=json"], {
    env: sessionEnv(current), encoding: "utf8", timeout: 6_000, windowsHide: true, maxBuffer: 128 * 1024,
  });
  return JSON.parse(result.stdout) as Stats;
}

async function stop(current: Session) {
  await exec(current.binary, ["--stop-server"], {
    env: sessionEnv(current), timeout: 5_000, windowsHide: true, maxBuffer: 128 * 1024,
  }).catch(() => undefined);
}

async function start(current: Session, childEnv: NodeJS.ProcessEnv) {
  return new Promise<void>((accept, reject) => {
    const child = spawn(current.binary, ["--start-server"], { env: childEnv, stdio: "ignore", windowsHide: true });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("Compiler daemon startup timed out"));
    }, 12_000);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("exit", (status) => {
      clearTimeout(timer);
      if (status === 0) accept(); else reject(new Error("Compiler daemon startup failed"));
    });
  });
}

async function reservePort() {
  return new Promise<number>((accept, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const info = server.address();
      server.close((error) => {
        if (error || !info || typeof info === "string") reject(error ?? new Error("No compiler cache port"));
        else accept(info.port);
      });
    });
  });
}

async function resolveCompiler() {
  const options: NodeJS.ProcessEnv = { ...cleanEnv(), MISE_ENABLE_TOOLS: "sccache" };
  if (env.MISE_ENV && /^[A-Za-z0-9._,-]{1,100}$/.test(env.MISE_ENV)) options.MISE_ENV = env.MISE_ENV;
  if (env.GITHUB_WORKSPACE && env.MISE_TRUSTED_CONFIG_PATHS === env.GITHUB_WORKSPACE) {
    options.MISE_TRUSTED_CONFIG_PATHS = env.GITHUB_WORKSPACE;
  }
  const result = await exec("mise", ["which", "sccache"], {
    env: options, encoding: "utf8", timeout: 10_000, windowsHide: true, maxBuffer: 64 * 1024,
  });
  const binary = result.stdout.trim();
  if (!safePath(binary) || !/^sccache(?:\.exe)?$/i.test(basename(binary)) || !statSync(binary).isFile()) {
    throw new Error("mise must resolve the installed sccache executable");
  }
  accessSync(binary, constants.X_OK);
  if (env.GITHUB_WORKSPACE) {
    const rel = relative(realpathSync(env.GITHUB_WORKSPACE), realpathSync(binary));
    if (!rel || (!isAbsolute(rel) && !/^\.\.[\\/]/.test(rel))) {
      throw new Error("sccache must be installed outside the checkout");
    }
  }
  return binary;
}

function saveSession(current: Session) { commandFile("GITHUB_STATE", "compiler_cache_session", JSON.stringify(current)); }
function output(mode: CacheMode | "not-run") { commandFile("GITHUB_OUTPUT", "mode", mode); }

async function main() {
  commandFile("GITHUB_STATE", "compiler_cache_post", "true");
  const requested = env.INPUT_MODE || "auto";
  const disable = env.INPUT_DISABLE || "false";
  if (!["auto", "read-only", "read-write"].includes(requested) || !["true", "false"].includes(disable)) {
    throw new Error("Invalid compiler cache mode or disable input");
  }
  if (disable === "true" || !events.has(env.GITHUB_EVENT_NAME ?? "")) {
    output("not-run");
    return;
  }
  const os = env.RUNNER_OS ?? "";
  const repo = env.GITHUB_REPOSITORY?.split("/")[1] ?? "";
  const namespace = env.INPUT_NAMESPACE || repo + "-v1-" + os;
  if (!runnerOS.has(os) || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/.test(namespace)) {
    throw new Error("Invalid compiler cache runner OS or namespace");
  }
  const mode: CacheMode = requested !== "read-only" && canWrite() ? "remote-read-write" : "remote-read-only";
  if (requested === "read-write" && mode === "remote-read-only") warning("Compiler cache write request ignored outside main Full CI.");
  let current: Session | undefined;
  try {
    const binary = await resolveCompiler();
    const temp = env.RUNNER_TEMP;
    if (!temp || !safePath(temp)) throw new Error("Invalid runner temp");
    const port = await reservePort();
    const dir = mkdtempSync(join(temp, "compiler-cache-"));
    current = { binary, dir, port };
    saveSession(current);
    writeFileSync(join(dir, "sccache.toml"), "", { mode: 0o600 });
    const client = sessionEnv(current);
    if (env.ACTIONS_RUNTIME_TOKEN && env.ACTIONS_RESULTS_URL) {
      try {
        await start(current, {
          ...client, SCCACHE_GHA_ENABLED: "on", SCCACHE_GHA_VERSION: namespace,
          SCCACHE_GHA_RW_MODE: mode === "remote-read-write" ? "READ_WRITE" : "READ_ONLY",
          ACTIONS_CACHE_SERVICE_V2: "on", ACTIONS_RUNTIME_TOKEN: env.ACTIONS_RUNTIME_TOKEN,
          ACTIONS_RESULTS_URL: env.ACTIONS_RESULTS_URL,
        });
        if (expected(await stats(current), mode)) current.mode = mode;
      } catch {
        // Child output/errors can mention internal cache service information. Log only the fallback.
      }
      if (!current.mode) {
        warning("Remote compiler cache unavailable or unverified; falling back to local.");
        await stop(current);
      }
    } else {
      warning("Cache service credentials unavailable; falling back to local.");
    }
    if (!current.mode) {
      await start(current, client);
      if (expected(await stats(current), "local")) current.mode = "local";
    }
    if (!current.mode) throw new Error("Compiler cache mode could not be verified");
    saveSession(current);
    for (const name of ["SCCACHE_CONF", "SCCACHE_DIR", "SCCACHE_SERVER_PORT"]) {
      commandFile("GITHUB_ENV", name, client[name]!);
    }
    commandFile("GITHUB_ENV", "RUSTC_WRAPPER", binary);
    output(current.mode);
    console.log("Compiler cache mode: " + current.mode);
  } catch {
    if (current) await stop(current);
    warning("Compiler cache NotRun; continue without this compiler wrapper.");
    output("not-run");
  }
}

function loadSession(raw: string): Session {
  const current = JSON.parse(raw) as Session;
  if (!current || !safePath(current.binary ?? "") || !safePath(current.dir ?? "") ||
      dirname(current.dir) !== resolve(env.RUNNER_TEMP ?? "") ||
      !basename(current.dir).startsWith("compiler-cache-") ||
      !Number.isInteger(current.port) || current.port < 1 || current.port > 65_535 ||
      (current.mode !== undefined && !["local", "remote-read-only", "remote-read-write"].includes(current.mode))) {
    throw new Error("Invalid compiler cache lifecycle state");
  }
  return current;
}

async function post() {
  if (!env.STATE_compiler_cache_session) return;
  const current = loadSession(env.STATE_compiler_cache_session);
  try {
    if (!current.mode) return;
    const status = await stats(current);
    const writes = status.stats?.cache_writes;
    if (!expected(status, current.mode) || !Number.isSafeInteger(writes) ||
        (current.mode === "remote-read-only" && writes !== 0)) {
      throw new Error("Compiler cache reports unexpected effective mode or successful writes");
    }
    console.log("Compiler cache verified: " + current.mode + "; " + writes + " writes");
    console.log("Cache hits: " + JSON.stringify(status.stats?.cache_hits ?? null));
    console.log("Cache misses: " + JSON.stringify(status.stats?.cache_misses ?? null));
  } catch {
    if (current.mode === "remote-read-only") throw new Error("Cannot prove active remote compiler cache was read-only with zero successful writes");
    warning("Compiler cache statistics unavailable; product verification is unaffected.");
  } finally {
    await stop(current);
    try { rmSync(current.dir, { recursive: true, force: true }); }
    catch { warning("Unable to remove temporary compiler cache data."); }
  }
}

try {
  if (env.STATE_compiler_cache_post === "true") await post(); else await main();
} catch (error) {
  const message = error instanceof Error && /^Invalid compiler cache (mode|runner OS|lifecycle)/.test(error.message)
    ? error.message : (env.STATE_compiler_cache_post === "true" ? "Compiler cache post check failed." : "Compiler cache action failed.");
  console.error("::error::" + message);
  process.exitCode = 1;
}
