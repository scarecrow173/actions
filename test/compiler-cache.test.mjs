import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const bundle = fileURLToPath(new URL("../actions/compiler-cache/dist/index.mjs", import.meta.url));
const fake = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const [cmd] = process.argv.slice(2);
const e = process.env;
const dir = e.HOME;
const hasToken = Boolean(e.ACTIONS_RUNTIME_TOKEN || e.ACTIONS_RESULTS_URL);
if (e.GIT_SSH_COMMAND || e.SSH_AUTH_SOCK || e.GITHUB_TOKEN || e["INPUT_GITHUB-TOKEN"]) process.exit(30);
if (e.MISE_TRUSTED_CONFIG_PATHS && cmd !== "which") process.exit(31);
if (hasToken && cmd !== "--start-server") process.exit(32);
if (cmd === "which") {
  if (e.MISE_TRUSTED_CONFIG_PATHS !== path.join(dir, "workspace") || e.MISE_ENABLE_TOOLS !== "sccache") process.exit(33);
  console.log(path.join(dir, "bin", "sccache"));
} else {
  const file = path.join(dir, "daemon-" + e.SCCACHE_SERVER_PORT);
  if (cmd === "--start-server") {
    if (hasToken && (e.ACTIONS_CACHE_SERVICE_V2 !== "on" || e.SCCACHE_GHA_ENABLED !== "on" ||
      e.SCCACHE_GHA_VERSION !== "repo-v1-Linux" || !["READ_ONLY", "READ_WRITE"].includes(e.SCCACHE_GHA_RW_MODE))) process.exit(34);
    if (hasToken && fs.existsSync(path.join(dir, "no-remote"))) process.exit(35);
    const mode = hasToken && e.SCCACHE_GHA_RW_MODE === "READ_ONLY" ? "ReadOnly" : "ReadWrite";
    fs.writeFileSync(file, JSON.stringify({ effective_cache_mode: mode, cache_location: hasToken ? "ghac, name: fixture" : "Local disk: test" }));
  } else if (cmd === "--stop-server") {
    fs.rmSync(file, { force: true });
    fs.writeFileSync(path.join(dir, "stopped"), "yes");
  } else if (cmd === "--show-stats") {
    const stats = JSON.parse(fs.readFileSync(file, "utf8"));
    stats.stats = { cache_writes: fs.existsSync(path.join(dir, "write-evidence")) ? 1 : 0, cache_misses: 4 };
    console.log(JSON.stringify(stats));
  } else process.exit(36);
}
`;

function fixture(t, override = {}) {
  const dir = mkdtempSync(join(tmpdir(), "compiler-cache-action-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin"), workspace = join(dir, "workspace");
  mkdirSync(bin);
  mkdirSync(workspace);
  for (const name of ["mise", "sccache"]) writeFileSync(join(bin, name), fake, { mode: 0o755 });
  for (const name of ["env", "output", "state"]) writeFileSync(join(dir, name), "");
  const env = {
    ...process.env, HOME: dir, PATH: bin + ":" + process.env.PATH, RUNNER_TEMP: dir, RUNNER_OS: "Linux",
    GITHUB_ENV: join(dir, "env"), GITHUB_OUTPUT: join(dir, "output"), GITHUB_STATE: join(dir, "state"),
    GITHUB_REPOSITORY: "owner/repo", GITHUB_JOB: "pr-fast-check", GITHUB_REF: "refs/pull/3/merge",
    GITHUB_EVENT_NAME: "pull_request", GITHUB_WORKFLOW_REF: "owner/repo/.github/workflows/pr.yml@refs/pull/3/merge",
    GITHUB_WORKSPACE: workspace, MISE_TRUSTED_CONFIG_PATHS: workspace,
    ACTIONS_RUNTIME_TOKEN: "fixture-not-a-real-token", ACTIONS_RESULTS_URL: "https://example.invalid/",
    GITHUB_TOKEN: "repo-token", "INPUT_GITHUB-TOKEN": "another-repo-token", GIT_SSH_COMMAND: "credential-path",
    SSH_AUTH_SOCK: "socket", ...override,
  };
  const values = (name, prefix = "") => Object.fromEntries(readFileSync(join(dir, name), "utf8").trim().split("\n").filter(Boolean).map(line => {
    const i = line.indexOf("=");
    return [prefix + line.slice(0, i), line.slice(i + 1)];
  }));
  const invoke = (extra) => spawnSync(process.execPath, [bundle], { encoding: "utf8", env: { ...env, ...extra }, timeout: 20_000 });
  return { dir, values, main: () => invoke({}), post: () => invoke(values("state", "STATE_")) };
}

test("packaged main and post verify remote-read-only and never export credentials", (t) => {
  const f = fixture(t, { INPUT_MODE: "read-write" });
  const started = f.main();
  assert.equal(started.status, 0, started.stderr);
  assert.match(started.stdout, /write request ignored/);
  assert.equal(f.values("output").mode, "remote-read-only");
  const exported = f.values("env");
  assert.deepEqual(Object.keys(exported).sort(), ["RUSTC_WRAPPER", "SCCACHE_CONF", "SCCACHE_DIR", "SCCACHE_SERVER_PORT"]);
  assert.equal(exported.RUSTC_WRAPPER, join(f.dir, "bin", "sccache"));
  const stopped = f.post();
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.match(stopped.stdout, /remote-read-only; 0 writes/);
  assert(!existsSync(exported.SCCACHE_CONF));
});
test("cleanly rejects active read-only cache proof with writes or unavailable stats", (t) => {
  for (const fault of ["write", "missing"]) {
    const f = fixture(t);
    assert.equal(f.main().status, 0);
    assert.equal(f.values("output").mode, "remote-read-only");
    if (fault === "write") writeFileSync(join(f.dir, "write-evidence"), "");
    else rmSync(join(f.dir, "daemon-" + f.values("env").SCCACHE_SERVER_PORT));
    const post = f.post();
    assert.notEqual(post.status, 0);
    assert.match(post.stderr, /post check failed/);
    assert(existsSync(join(f.dir, "stopped")));
  }
});
test("only actual main Full CI canonical jobs can launch a remote writer", (t) => {
  const full = { GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/main",
    GITHUB_WORKFLOW_REF: "owner/repo/.github/workflows/ci.yml@refs/heads/main", GITHUB_JOB: "verify" };
  for (const [override, mode] of [[{}, "remote-read-write"], [{ GITHUB_JOB: "ui-gpui-verify" }, "remote-read-only"],
    [{ GITHUB_WORKFLOW_REF: "owner/repo/.github/workflows/not-ci.yml@refs/heads/main" }, "remote-read-only"],
    [{ GITHUB_REF: "refs/tags/main" }, "remote-read-only"], [{ GITHUB_EVENT_NAME: "merge_group" }, "remote-read-only"]]) {
    const f = fixture(t, { ...full, ...override });
    assert.equal(f.main().status, 0);
    assert.equal(f.values("output").mode, mode);
    assert.equal(f.post().status, 0);
  }
});
test("remote unavailable falls back to local; disabled and untrusted resolver remain uncached", (t) => {
  const f = fixture(t);
  writeFileSync(join(f.dir, "no-remote"), "");
  const start = f.main();
  assert.equal(start.status, 0);
  assert.match(start.stdout, /falling back to local/);
  assert.equal(f.values("output").mode, "local");
  assert.equal(f.post().status, 0);
  for (const opts of [{ INPUT_DISABLE: "true" }, { MISE_TRUSTED_CONFIG_PATHS: "/other" }]) {
    const x = fixture(t, opts);
    assert.equal(x.main().status, 0);
    assert.equal(x.values("output").mode, "not-run");
    assert.deepEqual(x.values("env"), {});
    assert.equal(x.post().status, 0);
  }
});
