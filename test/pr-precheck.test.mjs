import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { analyzeDiff, classify, parseChanges } from "../actions/pr-precheck/dist/index.mjs";

const entry = fileURLToPath(new URL("../actions/pr-precheck/dist/index.mjs", import.meta.url));
const file = n => Array.from({ length: n }, (_, i) => "#[test]\nfn example_" + i + "() {}").join("\n");
test("pure warning analysis strict counts, thresholds and excluded data", () => {
  const pairs = [
    { path: "crates/a/src/lib.rs", base: "fn a() {}\n", head: "fn a() {}\n#[cfg(test)]\nmod tests {}\n" },
    { path: "crates/a/tests/growing.rs", base: file(5), head: file(26) },
    { path: "crates/a/tests/fixtures/reference.rs", head: file(51) },
    { path: "crates/a/tests/golden/case.rs", head: file(51) },
    { path: "crates/a/tests/data.rs", head: "version https://git-lfs.github.com/spec/v1\noid sha256:" + "a".repeat(64) },
    { path: "crates/a/tests/demo.snap", head: file(50) },
  ];
  assert.deepEqual(analyzeDiff(pairs), { testLineDelta: 44, sourceLineDelta: 0, testCountDelta: 21, warning: true });
  assert.equal(analyzeDiff(pairs, { override: true }).warning, false);
  assert.equal(analyzeDiff([{ path: "crates/a/src/foo_test.rs", head: file(20) }]).warning, false);
  assert.deepEqual(analyzeDiff([{ path: "crates/a/src/lib.rs", head: file(21) }]),
    { testLineDelta: 0, sourceLineDelta: 42, testCountDelta: 21, warning: true });
  for (const n of [400, 401]) {
    const head = "fn helper() {}\n".repeat(n);
    assert.equal(analyzeDiff([{ path: "tests/unit.rs", head }]).warning, n > 400);
    assert.equal(analyzeDiff([{ path: "tests/unit.rs", head }, { path: "crates/a/src/lib.rs", head }]).warning, false);
  }
});
const regular = path => ({ path, oldMode: "100644", newMode: "100644" });
test("safe file classifications and fail-full on unknown files", () => {
  assert.equal(classify([regular("docs/api/index.md"), regular("README.md")]).mode, "skip");
  assert.equal(classify([regular("crates/app/src/lib.rs")]).mode, "adaptive");
  for (const path of [".github/README.md", "docs/nested/AGENTS.md", "Cargo.toml", "mise.ci.toml", "ci/readme.md",
    "crates/app/fixtures/example.xyz", "crates/app/.cargo/config.toml", "crates/app/build.rs",
    "crates/ruviform-test-support/README.md", "crates/ruviform-test/README.md", "README.txt",
    "crates/app/Cargo.toml", "crates/app/tests/fixtures/helper.rs", "crates/app/src/data.json", "crates/app/ui/theme.toml",
    "crates/app/ui/things.wgsl", "crates/app/tests/report.snap", "crates/app/tests/render.wav", "crates/app/src/native.cpp"]) {
    assert.equal(classify([regular(path)]).mode, "full", path);
  }
  assert.notEqual(classify([{ path: "README.md", oldMode: "100644", newMode: "100755" }]).mode, "skip");
  const raw = (mode, path) => Buffer.from(":100644 " + mode + " aaaaaaa bbbbbbb M\0" + path + "\0");
  assert.deepEqual(parseChanges(raw("100644", "docs/MIDI details.md")), [regular("docs/MIDI details.md")]);
  assert.throws(() => parseChanges(raw("120000", "README.md")));
  assert.throws(() => parseChanges(raw("100644", "doc/\nlink.md")));
});
function mockPR(t, path, contents) {
  const temp = mkdtempSync(join(tmpdir(), "actions-precheck-test-"));
  t.after(() => rmSync(temp, { force: true, recursive: true }));
  const worktree = join(temp, "checkout"); mkdirSync(worktree);
  const git = (...args) => execFileSync("git", args, { cwd: worktree, encoding: "utf8",
    env: { ...process.env, LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      GIT_AUTHOR_NAME: "fixture", GIT_AUTHOR_EMAIL: "author@example.invalid", GIT_COMMITTER_NAME: "fixture", GIT_COMMITTER_EMAIL: "committer@example.invalid" }}).trim();
  git("init", "--quiet", "--object-format=sha1", "--initial-branch=main");
  writeFileSync(join(worktree, "initial"), "base\n");
  git("add", "."); git("commit", "--quiet", "-m", "base");
  const base = git("rev-parse", "HEAD");
  git("checkout", "--quiet", "-b", "fixture");
  const filePath = join(worktree, path); mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, contents);
  git("add", "."); git("commit", "--quiet", "-m", "head");
  const head = git("rev-parse", "HEAD");
  git("checkout", "--quiet", "main");
  git("merge", "--quiet", "--no-ff", "fixture", "-m", "test merge");
  const merge = git("rev-parse", "HEAD");
  const payload = join(temp, "payload"), output = join(temp, "output"), summary = join(temp, "summary");
  const repo = { full_name: "scarecrow173/synvelis" };
  return { run({ event = {}, env = {}, pr = {} } = {}) {
    writeFileSync(payload, JSON.stringify({ number: 14,
      pull_request: { draft: false, labels: [], body: "", base: { sha: base, repo }, head: { sha: head, repo }, ...pr }, ...event }));
    writeFileSync(output, ""); writeFileSync(summary, "");
    const proc = spawnSync(process.execPath, [entry], { cwd: worktree, encoding: "utf8", timeout: 12_000,
      env: { ...process.env, GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: payload,
        GITHUB_REPOSITORY: repo.full_name, GITHUB_WORKSPACE: worktree, GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary, GITHUB_REF: "refs/pull/14/merge", GITHUB_SHA: merge, ...env } });
    assert.equal(proc.status, 0, proc.stderr);
    return { stdout: proc.stdout, summary: readFileSync(summary, "utf8"),
      outputs: Object.fromEntries(readFileSync(output, "utf8").trim().split("\n").map(line => [line.slice(0,line.indexOf("=")), line.slice(line.indexOf("=") + 1)])) };
  }, base, head, repo };
}
test("Node24 dist uses real two parents and changed files; rejects different SHA, fork or draft", t => {
  const fixture = mockPR(t, "docs/MIDI details.md", "# Specification\n");
  assert.deepEqual(fixture.run().outputs, { skip: "true", mode: "skip", changed_files: '["docs/MIDI details.md"]' });
  const full = { skip: "false", mode: "full", changed_files: "[]" };
  assert.deepEqual(fixture.run({ env: { GITHUB_SHA: fixture.head } }).outputs, full);
  assert.deepEqual(fixture.run({ pr: { base: { sha: fixture.head, repo: fixture.repo } } }).outputs, full);
  assert.deepEqual(fixture.run({ pr: { draft: true } }).outputs, full);
  assert.deepEqual(fixture.run({ pr: { head: { sha: fixture.head, repo: { full_name: "somebody/fork" } } } }).outputs, full);
});
test("Node24 dist uses ordinary full scope for non-PR events even with a valid docs PR fixture", t => {
  const fixture = mockPR(t, "docs/overview.md", "# Overview\n");
  assert.equal(fixture.run().outputs.mode, "skip");
  for (const eventName of ["merge_group", "push", "workflow_dispatch"]) {
    const run = fixture.run({ env: { GITHUB_EVENT_NAME: eventName } });
    assert.deepEqual(run.outputs, { skip: "false", mode: "full", changed_files: "[]" }, eventName);
    assert.equal(run.stdout, "", eventName);
    assert.equal(run.summary, "", eventName);
  }
});
test("Node24 dist keeps full scope for a genuine PR changing a workspace input", t => {
  const fixture = mockPR(t, "Cargo.toml", "[workspace]\n");
  assert.deepEqual(fixture.run().outputs, {
    skip: "false", mode: "full", changed_files: '["Cargo.toml"]',
  });
});
test("Node24 dist warns without failing selected verification; named overrides work", t => {
  const fixture = mockPR(t, "crates/app/tests/example.rs", file(21));
  let run = fixture.run();
  assert.deepEqual(run.outputs, {
    skip: "false", mode: "adaptive", changed_files: '["crates/app/tests/example.rs"]',
  });
  assert.match(run.stdout, /::warning::Test growth/);
  assert.match(run.summary, /net 42 lines \/ 21 tests/);
  run = fixture.run({ pr: { labels: [{ name: "allow-large-tests" }] } });
  assert.doesNotMatch(run.stdout, /Test growth/);
  run = fixture.run({ pr: { body: "Reason\nTest-Ratchet-Override: required cross-platform regression" } });
  assert.doesNotMatch(run.stdout, /Test growth/);
  run = fixture.run({ pr: { body: "Test-Ratchet-Override:\nOther paragraphs" } });
  assert.match(run.stdout, /::warning::Test growth/);
});
