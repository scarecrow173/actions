import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { parseActionManifest } from "../scripts/action-layout.mjs";

const script = fileURLToPath(new URL("../actions/setup-ci-toolchain/options.sh", import.meta.url));
const manifest = new URL("../actions/setup-ci-toolchain/action.yml", import.meta.url);
const verified = {
  GITHUB_REPOSITORY: "owner/repo", GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/main",
  GITHUB_WORKFLOW_REF: "owner/repo/.github/workflows/ci.yml@refs/heads/main", GITHUB_JOB: "verify",
};

function invoke(t, extra = {}, shell = "bash") {
  const dir = mkdtempSync(join(tmpdir(), "setup-ci-action-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, "output");
  const environment = join(dir, "env");
  for (const file of [output, environment]) writeFileSync(file, "");
  const env = { ...process.env, GITHUB_OUTPUT: output, GITHUB_ENV: environment,
    CI_TOOLS: "rust@1.100.0 sccache node", CI_CACHE_SAVE: "true", CI_RESTORE_CARGO: "true",
    CI_CARGO_SUFFIX: "ui-gpui", CI_MISE_VERSION: "", CI_MISE_HASH: "a".repeat(64),
    CI_CARGO_HASH: "b".repeat(64), CI_RUNNER_OS: "Linux", ...verified, ...extra };
  const status = spawnSync(shell, [script], { env, encoding: "utf8" });
  return { status, output: readFileSync(output, "utf8"), env: readFileSync(environment, "utf8") };
}

test("actual setup entry uses explicit tool scope and compatible keys", (t) => {
  const checked = invoke(t);
  assert.equal(checked.status.status, 0, checked.status.stderr);
  assert.match(checked.output, /install_args=--locked rust@1.100.0 sccache node\n/);
  assert.match(checked.output, /enable_tools=rust,sccache,node\n/);
  assert.equal(checked.env, "MISE_ENABLE_TOOLS=rust,sccache,node\n");
  assert.match(checked.output, /mise_cache_key=mise-ci-v1-\{\{platform\}\}-a{64}\n/);
  assert.match(checked.output, /cargo_cache_key=Linux-cargo-ui-gpui-b{64}\n/);
  assert.match(checked.output, /save=true\n/);
  const daily = invoke(t, { GITHUB_EVENT_NAME: "schedule", CI_TOOLS: "node", CI_RESTORE_CARGO: "false", CI_CARGO_HASH: "" });
  assert.equal(daily.status.status, 0);
  assert.match(daily.output, /mise_cache_key=mise-ci-v1-\{\{platform\}\}-a{64}\n/);
  assert.match(daily.output, /save=false\n/);
  assert.doesNotMatch(daily.output, /cargo_cache_key/);
  const versioned = invoke(t, { CI_MISE_VERSION: "2026.12.13", CI_CARGO_SUFFIX: "" });
  assert.equal(versioned.status.status, 0);
  assert.match(versioned.output, /mise_cache_key=mise-ci-v1-\{\{platform\}\}-\{\{version\}\}-a{64}\n/);
  assert.match(versioned.output, /cargo_cache_key=Linux-cargo-b{64}\n/);
});
test("untrusted events, tag main, different workflows and non-writer jobs cannot save", (t) => {
  for (const override of [{ GITHUB_EVENT_NAME: "pull_request" }, { GITHUB_EVENT_NAME: "merge_group" },
    { GITHUB_REF: "refs/tags/main" }, { GITHUB_WORKFLOW_REF: "owner/repo/.github/workflows/other.yml@refs/heads/main" },
    { GITHUB_JOB: "ui-gpui-verify" }, { CI_CACHE_SAVE: "false" }]) {
    const actual = invoke(t, override);
    assert.equal(actual.status.status, 0);
    assert.match(actual.output, /save=false\n/);
  }
});
test("rejects control characters, switches, duplicate tools and invalid paths", (t) => {
  for (const override of [{ CI_TOOLS: "rust\nsave=true" }, { CI_TOOLS: "rust --force" },
    { CI_TOOLS: "rust rust@1.100.0" }, { CI_TOOLS: "rust;echo" }, { CI_CARGO_SUFFIX: "../msrv" },
    { CI_CARGO_HASH: "" }, { CI_MISE_VERSION: "latest" }, { CI_CACHE_SAVE: "yes" }, { CI_TOOLS: "   " }]) {
    const actual = invoke(t, override);
    assert.notEqual(actual.status.status, 0);
    assert.equal(actual.output, "");
    assert.equal(actual.env, "");
  }
});
test("tool names are ordered and only exact duplicates are rejected", (t) => {
  const actual = invoke(t, { CI_TOOLS: "node node-lts aqua:mozilla/sccache@0.19.0" });
  assert.equal(actual.status.status, 0, actual.status.stderr);
  assert.equal(actual.env, "MISE_ENABLE_TOOLS=node,node-lts,aqua:mozilla/sccache\n");
  assert.match(actual.output, /install_args=--locked node node-lts aqua:mozilla\/sccache@0.19.0\n/);
  const repeat = invoke(t, { CI_TOOLS: "node node-lts node@26.12.1" });
  assert.notEqual(repeat.status.status, 0);
  assert.match(repeat.status.stderr, /Repeated CI tool selector/);
  assert.equal(repeat.output + repeat.env, "");
});

const bash32 = process.env.BASH32_TEST_BIN;
test("genuine Bash 3.2 reads valid Mac tools and retains fail-closed validation", { skip: !bash32 }, (t) => {
  const version = spawnSync(bash32, ["--version"], { encoding: "utf8" });
  assert.equal(version.status, 0, version.stderr);
  assert.match(version.stdout, /^GNU bash, version 3\.2\./);
  const mac = { CI_RUNNER_OS: "macOS", GITHUB_JOB: "verify-macos", CI_TOOLS: "rust@1.100.0 node sccache" };
  for (const [extra, outcome] of [[{}, "true"], [{ GITHUB_EVENT_NAME: "pull_request" }, "false"]]) {
    const proven = invoke(t, { ...mac, ...extra }, bash32);
    assert.equal(proven.status.status, 0, proven.status.stderr);
    assert.equal(proven.env, "MISE_ENABLE_TOOLS=rust,node,sccache\n");
    assert.match(proven.output, /install_args=--locked rust@1.100.0 node sccache\n/);
    assert.match(proven.output, /cargo_cache_key=macOS-cargo-ui-gpui-b{64}\n/);
    assert.ok(proven.output.includes("save=" + outcome + "\n"));
  }
  for (const [value, message] of [["  ", /Expected at least one CI tool/],
    ["rust@1.100.0 node rust@1.99.0", /Repeated CI tool selector/],
    ["rust --force", /invalid CI tool selector/], ["rust\nsave=true", /space-separated list/]]) {
    const denied = invoke(t, { ...mac, CI_TOOLS: value }, bash32);
    assert.notEqual(denied.status.status, 0);
    assert.match(denied.status.stderr, message);
    assert.equal(denied.output + denied.env, "");
  }
});

test("manifest contains a single pinned standard mise setup and only trusted Cargo save path", () => {
  const { runs } = parseActionManifest(readFileSync(manifest, "utf8"), String(manifest));
  const [validate, mise, reader, writer] = runs.steps;
  assert.equal(runs.steps.length, 4);
  assert.match(validate.run, /options\.sh/);
  assert.match(mise.uses, /^jdx\/mise-action@[0-9a-f]{40}$/);
  assert.equal(mise.with.install, true);
  assert.equal(mise.with.github_token, "");
  assert.equal(mise.with.persist_github_token, false);
  assert.equal(mise.with.cache_save_post, false);
  assert.equal(mise.with.mise_dir, undefined);
  assert.match(reader.uses, /^actions\/cache\/restore@[0-9a-f]{40}$/);
  assert.match(reader.if, /save != 'true'/);
  assert.match(writer.uses, /^actions\/cache@[0-9a-f]{40}$/);
  assert.match(writer.if, /save == 'true'/);
  assert.equal(reader.with.path, writer.with.path);
  assert.doesNotMatch(reader.with.path, /target|credentials|config/);
});
