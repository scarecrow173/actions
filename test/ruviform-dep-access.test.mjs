import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { canUseDeployKey, createGitProbeEnv, knownHosts, resolvedRevision } from "../actions/ruviform-dep-access/dist/index.mjs";

const entry = fileURLToPath(new URL("../actions/ruviform-dep-access/dist/index.mjs", import.meta.url));
const source = "https://github.com/scarecrow173/ruviform.git";
const sha = "a".repeat(40), other = "b".repeat(40);
const lock = (revision = sha, url = source) => '[[package]]\nname="example"\nversion="1.0.0"\nsource="git+' + url + '#' + revision + '"\n';
const active = {
  GITHUB_REPOSITORY: "scarecrow173/audio-lens",
  GITHUB_WORKFLOW_REF: "scarecrow173/audio-lens/.github/workflows/ci.yml@refs/heads/main",
  GITHUB_JOB: "verify", GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "workflow_dispatch",
};

test("actual TOML split declarations, exact repo and a single immutable revision", () => {
  const ws = '[workspace.dependencies.rvf]\ngit = "' + source + '"\nfeatures = ["ipc"]\n';
  assert.equal(resolvedRevision(ws, lock() + lock(sha)), sha);
  assert.equal(resolvedRevision("[dependencies]\nlookalike = {git='https://github.com/other/ruviform.git', branch='dev'}", lock()), sha);
  assert.throws(() => resolvedRevision(ws + "branch = 'main'\n", lock()), /Do not set/);
  assert.throws(() => resolvedRevision("[target.'cfg(windows)'.dependencies.rvf]\ngit='" + source + "'\nrev='aa'", lock()), /Do not set/);
  assert.throws(() => resolvedRevision("[dependencies.rvf]\ngit='" + source + "?rev=aa'", lock()), /Do not set/);
  assert.throws(() => resolvedRevision(ws, lock() + lock(other)), /one commit/);
  assert.throws(() => resolvedRevision(ws, lock("short")), /invalid Ruviform source/);
  assert.throws(() => resolvedRevision(ws, lock(sha, "https://github.com/another/ruviform.git")), /one commit/);
  assert.throws(() => resolvedRevision(ws, lock(sha, "https://actor@github.com/scarecrow173/ruviform.git")), /canonical/);
});
test("typed SSH host key records and exact Full job secret authorization", () => {
  const key = "ssh-ed25519 " + "A".repeat(42) + "=";
  assert.equal(knownHosts({ ssh_keys: [key, key, "github.com arbitrary", "ssh-rsa\n" + key] }), "github.com " + key + "\n");
  assert.throws(() => knownHosts({ ssh_keys: ["prefix " + key] }), /no supported/);
  assert.equal(canUseDeployKey(active), true);
  for (const change of [{ GITHUB_REF: "refs/tags/main" }, { GITHUB_EVENT_NAME: "pull_request" },
    { GITHUB_EVENT_NAME: "merge_group" }, { GITHUB_JOB: "nightly" },
    { GITHUB_WORKFLOW_REF: active.GITHUB_WORKFLOW_REF.replace("ci.yml", "pr-fast-check.yml") },
    { GITHUB_REPOSITORY: "scarecrow173/fork" }]) assert.equal(canUseDeployKey({ ...active, ...change }), false);
});
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "actions-dep-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, "checkout"), temp = join(root, "temp"), bin = join(root, "bin");
  for (const d of [workspace, temp, bin]) mkdirSync(d);
  const output = join(root, "output"), additions = join(root, "env"), state = join(root, "state"), receipt = join(root, "receipt");
  const harness = join(root, "network-stub.mjs");
  for (const f of [output, additions, state, receipt]) writeFileSync(f, "");
  writeFileSync(join(workspace, "Cargo.toml"), "[dependencies.rvf]\ngit='" + source + "'\n");
  writeFileSync(join(workspace, "Cargo.lock"), lock());
  writeFileSync(harness, 'globalThis.fetch = async (url) => { if (url !== "https://api.github.com/meta") throw Error("unexpected fetch"); return new Response(JSON.stringify({ssh_keys:["ssh-ed25519 "+ "A".repeat(44)]})); };');
  writeFileSync(join(bin, "git"), [
    "#!/bin/sh", "set -eu",
    'printf "%s\\n" "$@" >> "' + receipt + '"',
    'test "${INPUT_DEPLOY_KEY-}" = "" && test "${ACTIONS_RUNTIME_TOKEN-}" = "" && test "${GITHUB_TOKEN-}" = ""',
    'test "$HOME" = "$PWD" && test "$GIT_CONFIG_NOSYSTEM" = 1 && test "$GIT_CONFIG_GLOBAL" = "$PWD/empty.gitconfig"',
    'test -f "$GIT_CONFIG_GLOBAL" && test ! -s "$GIT_CONFIG_GLOBAL" && test "$(stat -c %a "$GIT_CONFIG_GLOBAL")" = 600',
    'test "$1" = "-c" && test "$2" = "credential.helper=" && test "$3" = "ls-remote"',
    'if test "$5" = "git@github.com:scarecrow173/ruviform.git"; then',
    '  printf "%s" "$GIT_SSH_COMMAND" | grep -q StrictHostKeyChecking=yes',
    '  test "$(stat -c %a key)" = 600 && test -s known_hosts',
    '  if test -f "' + join(root,"fail-key") + '"; then exit 3; fi',
    'else',
    '  test "${GIT_SSH_COMMAND-}" = ""',
    '  if test -f "' + join(root,"fail-public") + '"; then printf "fatal: could not open empty.gitconfig; fake-auth@private.invalid\\n" >&2; exit 128; fi',
    'fi',
  ].join("\n") + "\n", { mode: 0o755 });
  const run = (opts = {}) => spawnSync(process.execPath, ["--import", pathToFileURL(harness).href, entry], {
    cwd: workspace, encoding: "utf8", timeout: 5_000,
    env: { PATH: bin + ":" + process.env.PATH, HOME: root, ...active,
      ACTIONS_RUNTIME_TOKEN: "runtime-fixture-not-for-child", GITHUB_TOKEN: "repo-fixture-not-for-child",
      GITHUB_WORKSPACE: workspace, RUNNER_TEMP: temp, GITHUB_OUTPUT: output, GITHUB_ENV: additions,
      GITHUB_STATE: state, ...opts },
  });
  const contents = f => readFileSync(f, "utf8");
  return { root, temp, run, got: () => contents(output), env: () => contents(additions),
    state: () => Object.fromEntries(contents(state).trim().split("\n").map(line => [line.slice(0,line.indexOf("=")), line.slice(line.indexOf("=") + 1)])),
    receipt: () => contents(receipt) };
}
const linux = { skip: process.platform !== "linux" };
test("Node24 dist probes only anonymous HTTPS with no ambient Git or credential state", linux, t => {
  const f = fixture(t);
  const run = f.run({ GIT_SSH_COMMAND: "must-not-flow-to-child" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(f.got(), new RegExp("resolved_sha=" + sha));
  assert.match(f.got(), /^mode=anonymous$/m);
  assert.match(f.receipt(), /https:\/\/github\.com\/scarecrow173\/ruviform\.git/);
  assert.equal(f.env(), "");
  assert.deepEqual(readdirSync(f.temp), []);
});
test("Node24 dist allowed SSH consumes secret without exporting it and cleans state in post", linux, t => {
  const f = fixture(t);
  const secret = "offline-key-fixture-do-not-leak";
  const run = f.run({ INPUT_DEPLOY_KEY: secret, GIT_CONFIG_COUNT: "2", CARGO_NET_GIT_FETCH_WITH_CLI: "false" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(f.got(), /^mode=deploy_key$/m);
  assert.match(f.receipt(), /git@github\.com:scarecrow173\/ruviform\.git/);
  assert.match(f.env(), /^GIT_CONFIG_COUNT=3$/m);
  assert.match(f.env(), /^GIT_CONFIG_KEY_2=url\.git@github\.com:scarecrow173\/ruviform\.git\.insteadOf$/m);
  const state = f.state();
  assert.ok(!JSON.stringify(state).includes(secret) && !f.env().includes(secret) && !run.stdout.includes(secret));
  const directory = JSON.parse(state.dep_access_cleanup).directory;
  assert.equal(existsSync(join(directory, "key")), true);
  const post = f.run({ STATE_dep_access_post: "true", STATE_dep_access_cleanup: state.dep_access_cleanup });
  assert.equal(post.status, 0, post.stderr);
  assert.equal(existsSync(directory), false);
  assert.match(f.env(), /GIT_CONFIG_COUNT=2\nGIT_CONFIG_KEY_2=\nGIT_CONFIG_VALUE_2=\nGIT_SSH_COMMAND=\nCARGO_NET_GIT_FETCH_WITH_CLI=false/);
});
test("Node24 dist denies unapproved events and never falls back from a failed key", linux, t => {
  const rejected = fixture(t);
  const denied = rejected.run({ INPUT_DEPLOY_KEY: "dummy", GITHUB_EVENT_NAME: "pull_request" });
  assert.notEqual(denied.status, 0);
  assert.match(denied.stderr, /approved main Full CI/);
  assert.equal(rejected.receipt(), "");
  const failed = fixture(t);
  writeFileSync(join(failed.root, "fail-key"), "");
  const result = failed.run({ INPUT_DEPLOY_KEY: "dummy" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /anonymous access was not attempted\. \(git-exit\)/);
  assert.match(failed.receipt(), /git@github\.com:/);
  assert.doesNotMatch(failed.receipt(), /https:/);
  assert.deepEqual(readdirSync(failed.temp), []);
});

test("the portable probe env gives real Git a regular empty config and excludes external credentials", t => {
  const root = mkdtempSync(join(tmpdir(), "actions-git-env-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outside = join(root, "external.gitconfig"), isolated = join(root, "isolated");
  mkdirSync(isolated);
  writeFileSync(outside, '[credential]\nhelper = custom-credential-fixture\n');
  const environment = createGitProbeEnv(isolated, {
    ...process.env, HOME: root, GIT_CONFIG_GLOBAL: outside, GIT_CONFIG_SYSTEM: outside,
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "credential.helper", GIT_CONFIG_VALUE_0: "not-allowed",
    GIT_SSH_COMMAND: "not allowed", GH_TOKEN: "never inherit", HTTPS_PROXY: "https://fake-auth@private.invalid",
  });
  assert.equal(environment.GIT_CONFIG_GLOBAL, join(isolated, "empty.gitconfig"));
  assert.equal(environment.HOME, isolated);
  assert.equal(environment.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(environment.GIT_CEILING_DIRECTORIES, root);
  assert.ok(statSync(environment.GIT_CONFIG_GLOBAL).isFile());
  assert.equal(statSync(environment.GIT_CONFIG_GLOBAL).size, 0);
  assert.ok(!["GIT_CONFIG_SYSTEM", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_SSH_COMMAND", "GH_TOKEN", "HTTPS_PROXY"]
    .some((name) => Object.hasOwn(environment, name)));
  const result = spawnSync("git", ["-c", "credential.helper=", "config", "--list"], {
    cwd: isolated, env: environment, encoding: "utf8", timeout: 5_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "credential.helper=");
});

test("Node24 dist reports only a safe Git failure category and removes anonymous config", linux, t => {
  const f = fixture(t);
  writeFileSync(join(f.root, "fail-public"), "");
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /^::error::Anonymous Ruviform access failed; no other authentication was attempted\. \(git-config\)\s*$/);
  assert.doesNotMatch(result.stderr + result.stdout + f.got(), /fake-auth|private\.invalid|empty\.gitconfig/);
  assert.doesNotMatch(f.got(), /^mode=/m);
  assert.doesNotMatch(f.receipt(), /git@github\.com:/);
  assert.deepEqual(readdirSync(f.temp), []);
});
