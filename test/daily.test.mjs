import { test } from "node:test";
import assert from "node:assert/strict";
import { createGitHubClient, decide, execute, markdownSummary } from "../lib/daily.mjs";

const sha = "a".repeat(40), otherSha = "b".repeat(40);
const repo = "sample/work", workflow = "verification.yaml", branch = "release/active";
const stamp = "2026-01-01T01:00:00Z";
const run = (over = {}) => ({
  id: 23, head_sha: sha, head_branch: branch, head_repository: { full_name: repo },
  event: "workflow_dispatch", path: `.github/workflows/${workflow}@refs/heads/${branch}`,
  run_attempt: 3, status: "completed", conclusion: "success",
  html_url: `https://github.com/${repo}/actions/runs/23`, created_at: stamp,
  actor: { login: "maintainer" }, triggering_actor: { login: "maintainer" },
  ...over,
});
const proof = (outcome = "verified") => ({ profile: { workflowFile: workflow }, assess: () => ({ outcome }) });
const invoke = async ({ runs = [[]], refs = [sha], proofOutcome, ...options } = {}) => {
  const calls = { refs: 0, lists: 0, jobs: [], posts: [] };
  const client = {
    getRefSha: async () => refs[Math.min(calls.refs++, refs.length - 1)],
    listRuns: async () => {
      const value = runs[Math.min(calls.lists++, runs.length - 1)];
      return Array.isArray(value) ? { runs: value, truncated: false } : value;
    },
    getFullCiAttempt: async (info) => { calls.jobs.push(info); return []; },
    dispatch: async (request) => { calls.posts.push(request); },
  };
  const value = await execute({
    repo, mainRef: branch, workflow, proof: proof(proofOutcome), client,
    confirmIntervalMs: 1, confirmTimeoutMs: 1, sleep: async () => {}, now: () => stamp,
    ...options,
  });
  return { ...value, calls };
};

test("requires proven current branch/SHA/attempt and skips verified history", async () => {
  const r = await invoke({ runs: [[run()]] });
  assert.equal(r.outcome, "skip-verified");
  assert.deepEqual(r.calls.jobs, [{ id: 23, sha, attempt: 3, conclusion: "success", branch, event: "workflow_dispatch" }]);
  assert.equal(r.calls.posts.length, 0);
  assert.equal(r.report.latestVerified.headSha, sha);
  assert.equal(decide({ mainSha: sha, mainRef: branch, runs: [run()] }).decision, "dispatch");
});

test("hosted success without lane proofs is never verified; optional NotRun is held", async () => {
  assert.equal((await invoke({ runs: [[run()]], proofOutcome: "unverified" })).outcome, "dry-run");
  assert.equal((await invoke({ runs: [[run({ conclusion: "failure" })]], proofOutcome: "optional-not-run" })).outcome, "hold-unknown");
});

test("in-flight, unknown, truncated and ambiguous recency do not dispatch", async () => {
  assert.equal((await invoke({ runs: [[run({ status: "in_progress" })]], dryRun: false })).outcome, "suppress-in-flight");
  assert.equal((await invoke({ runs: [[run({ status: "future" })]], dryRun: false })).outcome, "hold-unknown");
  assert.equal((await invoke({ runs: [{ runs: [], truncated: true }], dryRun: false })).outcome, "history-truncated");
  const r = await invoke({ runs: [[run(), run({ id: 22, conclusion: "failure" })]], dryRun: false });
  assert.equal(r.outcome, "hold-unknown");
  assert.equal(r.calls.posts.length, 0);
});

test("retries are bounded by original bot dispatch despite a human rerun", async () => {
  const r = await invoke({
    runs: [[run({ conclusion: "failure", actor: { login: "github-actions[bot]" } })]],
    maxAutoDispatches: 1, dryRun: false,
  });
  assert.equal(r.outcome, "budget-exhausted");
  assert.equal(r.calls.posts.length, 0);
});

test("malformed provenance returns error, not an unverified success", async () => {
  for (const invalid of [
    run({ head_repository: { full_name: "else/where" } }),
    run({ path: ".github/workflows/wrong.yml" }), run({ run_attempt: 0 }),
  ]) {
    const r = await invoke({ runs: [[invalid]], dryRun: false });
    assert.equal(r.outcome, "error");
    assert.equal(r.calls.jobs.length, 0);
    assert.equal(r.calls.posts.length, 0);
  }
});

test("default is safe dry-run; explicit branch movement recomputes", async () => {
  assert.equal((await invoke()).outcome, "dry-run");
  const r = await invoke({ refs: [sha, otherSha, otherSha], runs: [[], [run({ head_sha: otherSha })]] });
  assert.equal(r.outcome, "skip-verified");
  assert.deepEqual(r.report.observedShas, [sha, otherSha]);
  assert.equal(r.calls.posts.length, 0);
});

test("explicit dispatch copies the selected target SHA and emits a trusted direct link", async () => {
  const r = await invoke({ runs: [[], [run({ status: "queued", conclusion: null })]], dryRun: false, expectedShaInput: "tested_sha" });
  assert.equal(r.outcome, "dispatch-confirmed");
  assert.deepEqual(r.calls.posts, [{ workflow, ref: branch, inputs: { tested_sha: sha } }]);
  assert.match(markdownSummary(r.report), /https:\/\/github.com\/sample\/work\/actions\/runs\/23/);
});

test("mismatched landing and concurrent new runs are not verified", async () => {
  assert.equal((await invoke({ runs: [[], [run({ head_sha: otherSha })]], dryRun: false })).outcome, "dispatch-landed-mismatch");
  const r = await invoke({ runs: [[], [run(), run({ id: 24 })]], dryRun: false });
  assert.equal(r.outcome, "dispatched-unconfirmed");
  assert.equal(r.calls.posts.length, 1);
  assert.equal(r.report.latestVerified, null);
});

test("client uses same-origin API, exact attempt path and sends at most one POST", async () => {
  const requests = [];
  const path = "/repos/sample/work/actions/runs/23";
  const realProof = {
    profile: { workflowFile: workflow },
    readAttempt: async (get) => {
      await get(`${path}/attempts/3/jobs?per_page=100&page=1`);
      await get(`${path}/jobs?filter=all&per_page=100&page=1`);
      await get(path);
      return [];
    },
  };
  const fetchImpl = async (url, init) => {
    requests.push({ url, ...init });
    if (url.includes("/git/ref/")) return Response.json({ object: { sha } });
    if (url.includes("/dispatches")) return new Response(null, { status: 204 });
    return Response.json({ workflow_runs: [] });
  };
  const client = createGitHubClient({ token: "test-token", repo, proof: realProof, fetchImpl });
  assert.equal(await client.getRefSha(branch), sha);
  await client.getFullCiAttempt({ id: 23, attempt: 3 });
  await client.dispatch({ workflow, ref: branch, inputs: { expected_sha: sha } });
  assert.equal(requests.length, 5);
  assert.equal(requests[0].url, "https://api.github.com/repos/sample/work/git/ref/heads/release/active");
  assert.equal(requests.at(-1).method, "POST");
  assert.equal(requests.at(-1).headers["Content-Type"], "application/json");
  assert.ok(requests.every((r) => r.redirect === "error"));
});

test("client treats API/schema failures as errors and never includes a remote error body", async () => {
  const client = createGitHubClient({
    token: "test-token", repo, proof: { readAttempt() {} },
    fetchImpl: async () => new Response("private data", { status: 403 }),
  });
  await assert.rejects(() => client.listRuns({ workflow, branch }), (e) => e.status === 403 && !String(e).includes("private data"));
  const malformed = createGitHubClient({
    token: "test-token", repo, proof: { readAttempt() {} }, fetchImpl: async () => Response.json({}),
  });
  await assert.rejects(() => malformed.listRuns({ workflow, branch }), /missing workflow_runs array/);
});

test("proof reader cannot reach unrelated runs or API endpoints", async () => {
  let requests = 0;
  const client = createGitHubClient({
    token: "test-token", repo, proof: {
      readAttempt: (get) => get("/repos/sample/work/actions/runs/24/attempts/3/jobs?per_page=100&page=1"),
    },
    fetchImpl: async () => { requests++; return Response.json({}); },
  });
  await assert.rejects(() => client.getFullCiAttempt({ id: 23, attempt: 3 }), /unexpected run or Jobs API path/);
  assert.equal(requests, 0);
});
