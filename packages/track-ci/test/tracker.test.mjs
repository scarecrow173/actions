// tracker.test.mjs — Issue #368 ci-issue-tracker contract tests.
// Every GitHub API interaction goes through an injected mock client — these
// tests never touch the network and never create/update/close real issues.
// The matrix pins the fail-closed invariants: stale/ambiguous completions
// cannot overwrite newer state, old/divergent/uncovering successes cannot
// close newer failures, cancelled/unknown is neither success nor failure,
// authoritative run-history reconciliation defeats dropped/out-of-order
// notifications, and API failures propagate instead of being swallowed.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createProof } from "@scarecrow173/actions-core/proof";
const CHECKOUT_STEP = "Confirm revision";
const REQUIRED_JOBS = ["compile", "system-test", "pack"];
const OPTIONAL_JOBS = ["platform-preview"];
const FULL_CI_JOBS = [...REQUIRED_JOBS, ...OPTIONAL_JOBS];
function proofFor(scope) {
  return createProof({ workflowFile: scope.workflowFile, checkoutStep: CHECKOUT_STEP, requiredJobs: REQUIRED_JOBS,
    optionalJobs: OPTIONAL_JOBS, legacySummaryJobs: ["ci-summary"], optionalNotRunConclusions: ["cancelled", "skipped"] });
}
import {
  ALLOWED_EVENTS,
  RetiredJobsEvidence,
  classifyHistoryRecord,
  classifyRun,
  compareRunOrder,
  createTrackerScope,
  issueTitle,
  makeGhClient,
  mergeMarkerStates,
  parseMarker,
  plan,
  renderBody,
  renderMarker,
  run as runTracker,
  sanitizeConclusion,
  sanitizeSha,
  sanitizeText,
  sanitizeUrl,
  scopeMatches,
} from "../src/engine.ts";

const REPO = "example/application";
const SHA_A = "0123456789abcdef0123456789abcdef01234567";
const SHA_B = "89abcdef0123456789abcdef0123456789abcdef";
const SHA_C = "abcdef0123456789abcdef0123456789abcdef01";
const SHA_D = "def0123456789abcdef0123456789abcdef01234";
const RUN_URL = "https://github.com/example/application/actions/runs/123";
const runUrl = (id) => `https://github.com/example/application/actions/runs/${id}`;

const T1 = "2026-11-06T00:00:00Z";
const T2 = "2026-11-06T00:01:00Z";
const T3 = "2026-11-06T00:02:00Z";
const T4 = "2026-11-06T00:03:00Z";

const scope = createTrackerScope({ repo: REPO, workflow: "ci", workflowFile: "ci.yml", branch: "main", title: "Full CI" });
const run = (params) => runTracker({ dryRun: false, proof: proofFor(params.scope), ...params });

function payload(overrides = {}) {
  const wr = {
    id: 100,
    name: "ci",
    path: ".github/workflows/ci.yml",
    head_sha: SHA_A,
    head_branch: "main",
    event: "push",
    conclusion: "failure",
    html_url: RUN_URL,
    run_attempt: 1,
    updated_at: T1,
    status: "completed",
    head_repository: { full_name: REPO },
    ...(overrides.workflow_run ?? {}),
  };
  return { action: "completed", workflow_run: wr, ...rest(overrides) };
}
function rest(o) {
  const { workflow_run: _ignored, ...r } = o;
  return r;
}

// Raw runs-list entry (authoritative history fixture) — mirrors the shape
// GET /actions/workflows/{file}/runs returns, including workflow identity.
function histRun(id, sha, conclusion, updated_at, { attempt = 1, event = "push", status = "completed", branch = "main", repo = REPO, wfname = "ci", wfpath = ".github/workflows/ci.yml" } = {}) {
  return {
    id,
    head_sha: sha,
    head_branch: branch,
    event,
    conclusion,
    html_url: runUrl(id),
    run_attempt: attempt,
    updated_at,
    run_started_at: updated_at,
    status,
    path: wfpath,
    name: wfname,
    repository: { full_name: repo },
    head_repository: { full_name: repo, fork: false },
  };
}

function managedIssue(number, state, scopeOverrides = {}) {
  const s = { ...scope, ...scopeOverrides };
  const marker = JSON.parse(renderMarker(s, state).slice(`<!-- ci-issue-tracker:`.length, -4));
  return { number, body: renderMarker(s, state), marker };
}

// Marker state fixture in the current tuple shape.
function failureState(overrides = {}) {
  return {
    latest: { runId: 100, attempt: 1, updatedAt: T1 },
    failure: {
      sha: SHA_A,
      runId: 100,
      attempt: 1,
      updatedAt: T1,
      runUrl: RUN_URL,
      conclusion: "failure",
      firstSha: SHA_A,
      firstAt: T1,
      lastAt: T1,
      jobs: [],
    },
    history: [{ kind: "failure", runId: 100, attempt: 1, updatedAt: T1, sha: SHA_A, conclusion: "failure", at: T1 }],
    operationalNote: null,
    ...overrides,
  };
}

// Internal candidate shape used to drive plan() directly.
function cand(kind, { id, attempt = 1, updatedAt = T1, sha = SHA_A, conclusion = "failure", url = null } = {}, ambiguous = false) {
  return {
    kind,
    ambiguous,
    run: { id, sha, url: url ?? runUrl(id), conclusion, event: "push", attempt, updatedAt },
  };
}

const proofJobs = () => FULL_CI_JOBS.map((name) => ({
  name, run_attempt: 1, conclusion: "success",
  steps: [{ name: CHECKOUT_STEP, status: "completed", conclusion: "success" }],
}));

// Records every call; per-method responses are configurable.
function mockClient({
  issues = [],
  compare = "ahead",
  compareMap = {},
  jobs = [],
  history = [],
  attemptJobs = {},
  branchSha = SHA_C,
  failOn = null,
} = {}) {
  const calls = [];
  const proofCalls = [];
  const maybeFail = (name) => {
    if (failOn === name) throw new Error(`mock ${name} failure`);
    calls.push(name);
  };
  return {
    calls,
    proofCalls,
    ensureLabel: async (name, color) => maybeFail("ensureLabel"),
    listOpenIssues: async (label) => {
      maybeFail("listOpenIssues");
      return issues;
    },
    getRunHistory: async ({ workflowFile, branch }) => {
      maybeFail("getRunHistory");
      return history;
    },
    getFullCiAttempt: async (r) => {
      proofCalls.push(r.id);
      if (failOn === "getFullCiAttempt") throw new Error("getFullCiAttempt: Jobs API unavailable");
      if (attemptJobs[r.id] === "expired") throw new Error("old attempt expired");
      const rows = attemptJobs[r.id] ?? (r.conclusion === "success" ? proofJobs() :
        [{ name: "system-test", conclusion: "failure", steps: [] }]);
      return rows.map((job, index) => ({ ...job, id: index + 1, run_id: r.id, head_sha: r.sha, status: "completed", run_attempt: r.attempt }));
    },
    getRunJobs: async (id) => {
      maybeFail("getRunJobs");
      return jobs;
    },
    compareCommits: async (b, h) => {
      maybeFail("compareCommits");
      return compareMap[`${b}...${h}`] ?? compare;
    },
    getBranchHead: async (b) => {
      maybeFail("getBranchHead");
      return { sha: branchSha };
    },
    createIssue: async ({ title, body, labels }) => {
      maybeFail("createIssue");
      calls.push(`createIssue:${title}`);
      return { number: 500 };
    },
    updateIssue: async (n, { title, body }) => {
      maybeFail("updateIssue");
      calls.push(`updateIssue:#${n}`);
      return { number: n };
    },
    addComment: async (n, body) => {
      maybeFail("addComment");
      calls.push(`addComment:#${n}`);
      return {};
    },
    closeIssue: async (n) => {
      maybeFail("closeIssue");
      calls.push(`closeIssue:#${n}`);
      return {};
    },
  };
}

// ------------------------------------------------------- classifyRun ----

test("classifyRun accepts a valid main push run", () => {
  const c = classifyRun(payload(), scope);
  assert.equal(c.kind, "failure");
  assert.equal(c.run.id, 100);
  assert.equal(c.run.sha, SHA_A);
  assert.equal(c.run.url, RUN_URL);
  assert.equal(c.run.updatedAt, T1);
});

test("classifyRun accepts workflow_dispatch (daily scheduler / manual)", () => {
  const c = classifyRun(payload({ workflow_run: { event: "workflow_dispatch" } }), scope);
  assert.equal(c.kind, "failure");
});

test("classifyRun skips non-main branches and non-repo runs", () => {
  assert.equal(classifyRun(payload({ workflow_run: { head_branch: "feature-x" } }), scope).kind, "skip");
  assert.equal(
    classifyRun(payload({ workflow_run: { head_repository: { full_name: "fork/application" } } }), scope).kind,
    "skip",
  );
});

test("classifyRun skips non-allowed events and non-completed actions", () => {
  assert.equal(classifyRun(payload({ workflow_run: { event: "pull_request" } }), scope).kind, "skip");
  assert.equal(classifyRun(payload({ workflow_run: { event: "merge_group" } }), scope).kind, "skip");
  assert.equal(classifyRun(payload({ workflow_run: { event: "schedule" } }), scope).kind, "skip");
  assert.equal(classifyRun(payload({ action: "requested" }), scope).kind, "skip");
  assert.equal(classifyRun({}, scope).kind, "skip");
});

test("classifyRun rejects malformed run metadata", () => {
  assert.equal(classifyRun(payload({ workflow_run: { id: "abc" } }), scope).kind, "skip");
  assert.equal(classifyRun(payload({ workflow_run: { head_sha: "not-a-sha" } }), scope).kind, "skip");
  assert.equal(classifyRun(payload({ workflow_run: { id: null } }), scope).kind, "skip");
  assert.equal(classifyRun(payload({ workflow_run: { run_attempt: null } }), scope).kind, "skip");
});

test("classifyRun requires status=completed on a completed action", () => {
  // A missing or contradicting status is a malformed payload, never
  // silently treated as completed evidence.
  assert.equal(classifyRun(payload({ workflow_run: { status: "in_progress" } }), scope).kind, "skip");
  assert.equal(classifyRun(payload({ workflow_run: { status: "queued" } }), scope).kind, "skip");
  assert.equal(classifyRun(payload({ workflow_run: { status: null } }), scope).kind, "skip");
  assert.equal(classifyRun(payload({ workflow_run: { status: undefined } }), scope).kind, "skip");
  assert.equal(classifyRun(payload({ workflow_run: { status: "completed" } }), scope).kind, "failure");
});

test("classifyRun conclusion matrix", () => {
  const k = (conclusion) => classifyRun(payload({ workflow_run: { conclusion } }), scope).kind;
  assert.equal(k("success"), "success");
  assert.equal(k("failure"), "failure");
  assert.equal(k("timed_out"), "failure");
  assert.equal(k("startup_failure"), "failure");
  for (const c of ["cancelled", "skipped", "neutral", "stale", "action_required", null, "weird"]) {
    assert.equal(k(c), "operational", c);
  }
});

test("ALLOWED_EVENTS is the explicit push+workflow_dispatch allowlist", () => {
  assert.deepEqual(ALLOWED_EVENTS, ["push", "workflow_dispatch"]);
});

// ---------------------------------------------------------- ordering -----

test("compareRunOrder: same run id orders strictly by attempt", () => {
  const ref = { runId: 100, attempt: 1, updatedAt: T1 };
  assert.equal(compareRunOrder({ id: 100, attempt: 2, updatedAt: T1 }, ref), "newer");
  assert.equal(compareRunOrder({ id: 100, attempt: 1, updatedAt: T1 }, ref), "same");
  assert.equal(compareRunOrder({ id: 100, attempt: 1, updatedAt: T4 }, ref), "same");
});

test("compareRunOrder: different run ids order by updated_at (old-run rerun lands newer)", () => {
  const ref = { runId: 300, attempt: 1, updatedAt: T3 };
  // run 100's second attempt completed AFTER run 300 — (id,attempt) alone
  // would call this stale; updated_at proves it newer.
  assert.equal(compareRunOrder({ id: 100, attempt: 2, updatedAt: T4 }, ref), "newer");
  assert.equal(compareRunOrder({ id: 100, attempt: 2, updatedAt: T2 }, ref), "stale");
});

test("compareRunOrder: missing/equal timestamps on different ids are ambiguous, never success", () => {
  const ref = { runId: 300, attempt: 1, updatedAt: null };
  assert.equal(compareRunOrder({ id: 200, attempt: 1, updatedAt: T2 }, ref), "ambiguous");
  const ref2 = { runId: 300, attempt: 1, updatedAt: T2 };
  assert.equal(compareRunOrder({ id: 200, attempt: 1, updatedAt: T2 }, ref2), "ambiguous");
});

// ---------------------------------------------------------------- plan ---

test("failure + no open issue → create", () => {
  const c = classifyRun(payload(), scope);
  const actions = plan({
    classified: c,
    canonical: null,
    newest: cand("failure", { id: 100, updatedAt: T1 }),
    newestFailure: cand("failure", { id: 100, updatedAt: T1 }),
    jobs: [],
  });
  const create = actions.find((a) => a.type === "create");
  assert.ok(create);
  assert.equal(create.state.failure.sha, SHA_A);
  assert.deepEqual(create.state.latest, { runId: 100, attempt: 1, updatedAt: T1 });
  assert.equal(create.state.history.length, 1);
});

test("failure + open issue + newer evidence → update preserving first detection", () => {
  const canonical = managedIssue(42, failureState());
  const mergedState = canonical.marker.state;
  const nf = cand("failure", { id: 150, updatedAt: T2, sha: SHA_B });
  const actions = plan({
    canonical,
    mergedState,
    newest: nf,
    newestFailure: nf,
    jobs: [{ name: "verify", conclusion: "failure" }],
  });
  const update = actions.find((a) => a.type === "update");
  assert.ok(update);
  assert.equal(update.issue, 42);
  assert.equal(update.state.failure.sha, SHA_B);
  assert.equal(update.state.failure.runId, 150);
  assert.equal(update.state.failure.firstSha, SHA_A, "first detection sha preserved");
  assert.deepEqual(update.state.latest, { runId: 150, attempt: 1, updatedAt: T2 });
  assert.equal(update.state.history.at(-1).runId, 150);
});

test("failure + open issue + stale/ambiguous evidence → noop", () => {
  const canonical = managedIssue(42, failureState());
  const mergedState = canonical.marker.state;
  const stale = cand("failure", { id: 50, updatedAt: T1, sha: SHA_A });
  stale.run.updatedAt = "2026-11-05T00:00:00Z"; // provably older than stored T1
  const actions = plan({ canonical, mergedState, newest: stale, newestFailure: stale, jobs: [] });
  assert.ok(actions.every((a) => a.type === "noop"));
  assert.match(actions[0].reason, /stale-failure/);
});

test("success + open issue + all guards → close", () => {
  for (const cmp of ["identical", "ahead"]) {
    const canonical = managedIssue(42, failureState());
    const s = cand("success", { id: 300, updatedAt: T3, sha: SHA_B, conclusion: "success" });
    const nf = cand("failure", { id: 100, updatedAt: T1 });
    const actions = plan({
      canonical,
      mergedState: canonical.marker.state,
      newest: s,
      newestFailure: nf,
      coveringSuccess: s,
      coverage: cmp,
      mainCoverage: "ahead",
    });
    const close = actions.find((a) => a.type === "close-recovered");
    assert.ok(close, cmp);
    assert.equal(close.issue, 42);
    assert.equal(close.recovery.sha, SHA_B);
    assert.equal(close.recovery.attempt, 1);
  }
});

test("success + open issue + behind/diverged coverage → no close", () => {
  for (const cmp of ["behind", "diverged"]) {
    const canonical = managedIssue(42, failureState());
    const s = cand("success", { id: 300, updatedAt: T3, sha: SHA_B, conclusion: "success" });
    const nf = cand("failure", { id: 100, updatedAt: T1 });
    const actions = plan({
      canonical,
      mergedState: canonical.marker.state,
      newest: s,
      newestFailure: nf,
      coveringSuccess: s,
      coverage: cmp,
      mainCoverage: "ahead",
    });
    assert.ok(!actions.some((a) => a.type === "close-recovered"), cmp);
    assert.ok(actions.some((a) => a.type === "update"), cmp);
  }
});

test("success + open issue + success not covering current main tip → no close", () => {
  const canonical = managedIssue(42, failureState());
  const s = cand("success", { id: 300, updatedAt: T3, sha: SHA_B, conclusion: "success" });
  const nf = cand("failure", { id: 100, updatedAt: T1 });
  const actions = plan({
    canonical,
    mergedState: canonical.marker.state,
    newest: s,
    newestFailure: nf,
    coveringSuccess: s,
    coverage: "ahead",
    mainCoverage: "behind", // main moved past the success — tip unverified
  });
  assert.ok(!actions.some((a) => a.type === "close-recovered"));
  const update = actions.find((a) => a.type === "update");
  assert.ok(update);
  assert.match(update.state.operationalNote, /compare-main/);
});

test("success + open issue + ambiguous ordering → hold, never close", () => {
  const canonical = managedIssue(42, failureState());
  const s = cand("success", { id: 300, updatedAt: T3, sha: SHA_B, conclusion: "success" }, true);
  const actions = plan({
    canonical,
    mergedState: canonical.marker.state,
    newest: s,
    newestFailure: cand("failure", { id: 100, updatedAt: T1 }),
    coverage: "ahead",
    mainCoverage: "ahead",
  });
  assert.ok(!actions.some((a) => a.type === "close-recovered"));
  const update = actions.find((a) => a.type === "update");
  assert.ok(update);
  assert.match(update.state.operationalNote, /ambiguous/);
});

test("success + no open issue → noop", () => {
  const s = cand("success", { id: 300, updatedAt: T3, sha: SHA_B, conclusion: "success" });
  assert.ok(plan({ canonical: null, newest: s }).every((a) => a.type === "noop"));
});

test("operational + open issue + newer run → note update, never close/create", () => {
  const canonical = managedIssue(42, failureState());
  const op = cand("operational", { id: 300, updatedAt: T3, conclusion: "cancelled" });
  const actions = plan({
    canonical,
    mergedState: canonical.marker.state,
    newest: op,
    newestFailure: cand("failure", { id: 100, updatedAt: T1 }),
  });
  const update = actions.find((a) => a.type === "update");
  assert.ok(update);
  assert.deepEqual(update.state.latest, { runId: 300, attempt: 1, updatedAt: T3 });
  assert.match(update.state.operationalNote, /cancelled/);
  assert.equal(update.state.failure.sha, SHA_A, "failure state untouched");
  assert.ok(!actions.some((a) => a.type === "create" || a.type === "close-recovered"));
});

test("operational + stale run → noop", () => {
  const canonical = managedIssue(42, failureState({
    latest: { runId: 500, attempt: 1, updatedAt: T4 },
  }));
  const op = cand("operational", { id: 300, updatedAt: T3, conclusion: "cancelled" });
  assert.ok(
    plan({
      canonical,
      mergedState: canonical.marker.state,
      newest: op,
      newestFailure: cand("failure", { id: 100, updatedAt: T1 }),
    }).every((a) => a.type === "noop"),
  );
});

// ------------------------------------------------------- marker/sanitize -

test("marker roundtrip preserves scope and state", () => {
  const state = failureState();
  const body = renderBody(scope, state);
  const parsed = parseMarker(body);
  assert.ok(parsed);
  assert.ok(scopeMatches(parsed.scope, scope));
  assert.equal(parsed.state.failure.sha, SHA_A);
  assert.deepEqual(parsed.state.latest, { runId: 100, attempt: 1, updatedAt: T1 });
});

test("parseMarker accepts legacy flat latestRunId/latestAttempt markers", () => {
  const legacy = failureState();
  legacy.latestRunId = 100;
  legacy.latestAttempt = 2;
  delete legacy.latest;
  const parsed = parseMarker(renderMarker(scope, legacy));
  assert.ok(parsed);
  assert.deepEqual(parsed.state.latest, { runId: 100, attempt: 2, updatedAt: null });
});

test("parseMarker rejects missing/broken/foreign markers", () => {
  assert.equal(parseMarker("no marker here"), null);
  assert.equal(parseMarker("<!-- ci-issue-tracker:{broken -->"), null);
  assert.equal(parseMarker(renderMarker(scope, failureState()).replace('"v":1', '"v":2')), null);
  const foreign = parseMarker(
    renderMarker({ ...scope, branch: "release" }, failureState()),
  );
  assert.ok(foreign);
  assert.ok(!scopeMatches(foreign.scope, scope));
});

test("mergeMarkerStates adopts the newest failure wholesale and unions histories", () => {
  const older = failureState();
  const newer = failureState({
    latest: { runId: 400, attempt: 1, updatedAt: T4 },
    failure: { ...failureState().failure, sha: SHA_D, runId: 400, updatedAt: T4 },
    history: [{ kind: "failure", runId: 400, attempt: 1, updatedAt: T4, sha: SHA_D, conclusion: "failure", at: T4 }],
  });
  const merged = mergeMarkerStates([older, newer]);
  assert.equal(merged.failure.runId, 400);
  assert.equal(merged.failure.sha, SHA_D);
  assert.deepEqual(merged.latest, { runId: 400, attempt: 1, updatedAt: T4 });
  assert.equal(merged.history.length, 2);
  // order-independent
  const merged2 = mergeMarkerStates([newer, older]);
  assert.equal(merged2.failure.runId, 400);
});

test("sanitize helpers bound all API-derived values", () => {
  assert.equal(sanitizeSha(SHA_A), SHA_A);
  assert.equal(sanitizeSha("zzz"), null);
  assert.equal(sanitizeUrl(RUN_URL), RUN_URL);
  assert.equal(sanitizeUrl("https://evil.example.com/x"), null);
  assert.equal(sanitizeUrl("javascript:alert(1)"), null);
  assert.equal(sanitizeText("a|b`c\n d\x00e"), "abc de");
  assert.equal(sanitizeConclusion("failure"), "failure");
  assert.equal(sanitizeConclusion("bogus"), "unknown");
  const long = "x".repeat(200);
  assert.ok(sanitizeText(long).length <= 101);
});

test("job name injection cannot break the issue table", () => {
  const state = failureState();
  // sanitizeText output as produced by run()'s jobs mapping.
  state.failure.jobs = [
    { name: sanitizeText("verify | [x](https://evil) `code`\nnewline"), conclusion: "failure" },
  ];
  const body = renderBody(scope, state);
  const tableLine = body.split("\n").find((l) => l.startsWith("| verify"));
  assert.ok(tableLine, "sanitized job row exists");
  assert.ok(!tableLine.includes("`") && !tableLine.includes("\r"), tableLine);
  const parsed = parseMarker(body);
  assert.ok(parsed, "marker still parseable after hostile job name");
});

test("marker JSON cannot be broken out of by --> sequences in state", () => {
  const state = failureState();
  state.operationalNote = "note --> injected <b>html</b>";
  const body = renderBody(scope, state);
  const markerLine = body.split("\n")[0];
  assert.ok(markerLine.startsWith("<!--") && markerLine.endsWith("-->"), markerLine);
  // inside the comment payload there is no `-->` that could terminate it early.
  assert.ok(!markerLine.slice(4, -3).includes("-->"));
  const parsed = parseMarker(body);
  assert.equal(parsed.state.operationalNote, "note --> injected <b>html</b>");
});

// ------------------------------------------------------------------ run ---

test("run: skip events make zero API calls", async () => {
  const client = mockClient();
  const res = await run({ payload: payload({ workflow_run: { head_branch: "pr-1" } }), client, scope });
  assert.equal(res.classified.kind, "skip");
  assert.deepEqual(client.calls, []);
});

test("run: first failure creates one issue using exact-attempt Jobs evidence", async () => {
  const client = mockClient({ issues: [], jobs: [{ name: "verify", conclusion: "failure" }] });
  const res = await run({ payload: payload(), client, scope });
  assert.ok(res.applied.some((a) => a.type === "create" && a.issue === 500));
  const order = client.calls.join(",");
  assert.ok(order.startsWith("listOpenIssues,getRunHistory") && order.indexOf("ensureLabel") < order.indexOf("createIssue"));
  assert.deepEqual(client.proofCalls, [100]);
  assert.ok(!client.calls.includes("getRunJobs"), "do not replace exact-attempt evidence with latest-only Jobs");
  assert.ok(!client.calls.includes("compareCommits"), "no compare needed on lone failure");
});

test("run: foreign labeled issue is untouched and a fresh issue is created", async () => {
  const foreign = { number: 9, body: "human issue with the label", pull_request: undefined };
  const client = mockClient({ issues: [foreign] });
  const res = await run({ payload: payload(), client, scope });
  assert.ok(res.applied.some((a) => a.type === "create"));
  assert.ok(!client.calls.some((c) => c.includes("#9")), "foreign issue #9 never modified");
});

test("run: success closes covered issue via both compares", async () => {
  const issue = managedIssue(42, failureState());
  const success = histRun(300, SHA_B, "success", T3);
  const client = mockClient({
    issues: [{ number: 42, body: issue.body }],
    history: [success, histRun(100, SHA_A, "failure", T1)],
    branchSha: SHA_B,
  });
  const res = await run({
    payload: payload({ workflow_run: { id: 300, conclusion: "success", head_sha: SHA_B, updated_at: T3 } }),
    client,
    scope,
  });
  assert.ok(res.applied.some((a) => a.type === "close-recovered" && a.issue === 42));
  assert.equal(client.calls.filter((c) => c === "compareCommits").length, 2, "failure-coverage + main-coverage");
  assert.ok(client.calls.includes("closeIssue:#42"));
  assert.ok(!client.calls.includes("getRunJobs"), "no jobs fetch needed on success");
});

test("run: behind success does not close", async () => {
  const issue = managedIssue(42, failureState());
  const client = mockClient({
    issues: [{ number: 42, body: issue.body }],
    history: [histRun(300, SHA_B, "success", T3), histRun(100, SHA_A, "failure", T1)],
    compare: "behind",
    branchSha: SHA_B,
  });
  const res = await run({
    payload: payload({ workflow_run: { id: 300, conclusion: "success", head_sha: SHA_A, updated_at: T3 } }),
    client,
    scope,
  });
  assert.ok(!res.applied.some((a) => a.type === "close-recovered"));
  assert.ok(!client.calls.includes("closeIssue:#42"));
});

test("run: API failures propagate instead of being swallowed", async () => {
  for (const failOn of [
    "ensureLabel",
    "listOpenIssues",
    "getRunHistory",
    "getFullCiAttempt",
    "updateIssue",
    "compareCommits",
  ]) {
    const issue = managedIssue(42, failureState());
    const client = mockClient({
      issues: failOn === "updateIssue" || failOn === "compareCommits" ? [{ number: 42, body: issue.body }] : [],
      history: [histRun(300, SHA_B, failOn === "compareCommits" ? "success" : "failure", T3)],
      compare: "ahead",
      branchSha: SHA_B,
      failOn,
    });
    const p =
      failOn === "compareCommits"
        ? payload({ workflow_run: { id: 300, conclusion: "success", head_sha: SHA_B, updated_at: T3 } })
        : payload({ workflow_run: { id: 300, updated_at: T3 } });
    await assert.rejects(() => run({ payload: p, client, scope }), new RegExp(failOn), failOn);
  }
});

// ------------------------------------------- coordinator regressions -----

// (1) Stale success must not close when the newest execution is
// cancelled/operational — even if compare says the old success covers the
// recorded failure's revision.
test("run: stale success does not close when a newer cancelled run exists", async () => {
  const stored = failureState({
    latest: { runId: 300, attempt: 1, updatedAt: T3 },
    operationalNote: "cancelled",
  });
  const issue = managedIssue(42, stored);
  const client = mockClient({
    issues: [{ number: 42, body: issue.body }],
    history: [
      histRun(300, SHA_C, "cancelled", T3),
      histRun(200, SHA_B, "success", T2),
      histRun(100, SHA_A, "failure", T1),
    ],
    compare: "ahead", // compare(A→B)=ahead — the old buggy trigger
    branchSha: SHA_C,
  });
  const res = await run({
    payload: payload({ workflow_run: { id: 200, conclusion: "success", head_sha: SHA_B, updated_at: T2 } }),
    client,
    scope,
  });
  assert.ok(!res.applied.some((a) => a.type === "close-recovered"), "newest evidence is cancelled — no close");
  assert.ok(!client.calls.includes("closeIssue:#42"), "issue stays open");
  assert.equal(res.effective.kind, "operational");
});

// (1b) A success that does not cover the CURRENT main tip cannot close —
// main is verified, not merely the old failed revision.
test("run: success behind current main tip does not close", async () => {
  const issue = managedIssue(42, failureState());
  const client = mockClient({
    issues: [{ number: 42, body: issue.body }],
    history: [histRun(200, SHA_B, "success", T2), histRun(100, SHA_A, "failure", T1)],
    compareMap: { [`${SHA_A}...${SHA_B}`]: "ahead", [`${SHA_C}...${SHA_B}`]: "behind" },
    branchSha: SHA_C, // main moved to C after the success
  });
  const res = await run({
    payload: payload({ workflow_run: { id: 200, conclusion: "success", head_sha: SHA_B, updated_at: T2 } }),
    client,
    scope,
  });
  assert.ok(!res.applied.some((a) => a.type === "close-recovered"));
  assert.ok(!client.calls.includes("closeIssue:#42"));
});

// (1c) When the branch head cannot be fetched, a close-candidate run fails
// the job instead of silently closing.
test("run: unavailable branch head on a close candidate propagates, never closes", async () => {
  const issue = managedIssue(42, failureState());
  const client = mockClient({
    issues: [{ number: 42, body: issue.body }],
    history: [histRun(200, SHA_B, "success", T2), histRun(100, SHA_A, "failure", T1)],
    failOn: "getBranchHead",
  });
  await assert.rejects(
    run({
      payload: payload({ workflow_run: { id: 200, conclusion: "success", head_sha: SHA_B, updated_at: T2 } }),
      client,
      scope,
    }),
    /getBranchHead/,
  );
  assert.ok(!client.calls.includes("closeIssue:#42"));
});

// (2) A delayed old failure event must not resurrect an issue that a newer
// covering success already resolved — arrival order is not truth.
test("run: delayed stale failure does not create when a newer success covers it", async () => {
  const client = mockClient({
    issues: [],
    history: [histRun(200, SHA_B, "success", T2), histRun(100, SHA_A, "failure", T1)],
    compare: "ahead",
  });
  const res = await run({ payload: payload(), client, scope }); // failure run 100 @T1
  assert.ok(res.applied.every((a) => a.type === "noop"));
  assert.ok(!client.calls.some((c) => c.startsWith("createIssue")), "stale failure does not file");
});

test("run: delayed stale failure still creates when the newer success does not cover it", async () => {
  const client = mockClient({
    issues: [],
    history: [histRun(200, SHA_B, "success", T2), histRun(100, SHA_A, "failure", T1)],
    compareMap: { [`${SHA_A}...${SHA_B}`]: "diverged" },
  });
  const res = await run({ payload: payload(), client, scope });
  assert.ok(res.applied.some((a) => a.type === "create"));
});

test("run: missing history evidence is fail-closed — the event itself still files", async () => {
  const client = mockClient({ issues: [], history: [] });
  const res = await run({ payload: payload(), client, scope });
  assert.ok(res.applied.some((a) => a.type === "create"));
});

// (3) Duplicate consolidation must merge the newest marker state FIRST —
// the newer failure held by a duplicate can never be lost to an old success.
test("run: duplicate holding the newest failure survives consolidation — no close", async () => {
  const low = managedIssue(10, failureState()); // failure run 100 @T1
  const high = managedIssue(
    77,
    failureState({
      latest: { runId: 400, attempt: 1, updatedAt: T4 },
      failure: { ...failureState().failure, runId: 400, sha: SHA_D, updatedAt: T4, runUrl: runUrl(400) },
      history: [{ kind: "failure", runId: 400, attempt: 1, updatedAt: T4, sha: SHA_D, conclusion: "failure", at: T4 }],
    }),
  );
  const client = mockClient({
    issues: [
      { number: 10, body: low.body },
      { number: 77, body: high.body },
    ],
    history: [
      histRun(400, SHA_D, "failure", T4),
      histRun(200, SHA_B, "success", T2),
      histRun(100, SHA_A, "failure", T1),
    ],
    compare: "ahead",
  });
  const res = await run({
    payload: payload({ workflow_run: { id: 200, conclusion: "success", head_sha: SHA_B, updated_at: T2 } }),
    client,
    scope,
  });
  assert.ok(!res.applied.some((a) => a.type === "close-recovered"), "old success never closes newer failure");
  assert.ok(!client.calls.includes("closeIssue:#10"), "canonical stays open");
  assert.ok(client.calls.includes("closeIssue:#77"), "duplicate consolidated");
  const write = res.applied.find((a) => (a.type === "merge-state" || a.type === "update") && a.issue === 10);
  assert.ok(write, "canonical adopts merged newest state");
  assert.equal(write.state.failure.runId, 400, "newest failure preserved");
});

// (4) An OLD run's rerun can complete after newer runs — (id,attempt) alone
// under-orders it. updated_at-aware ordering must treat it as new evidence.
test("run: old run rerun completing later updates instead of going stale", async () => {
  const stored = failureState({
    latest: { runId: 300, attempt: 1, updatedAt: T3 },
  });
  const issue = managedIssue(42, stored);
  const client = mockClient({
    issues: [{ number: 42, body: issue.body }],
    history: [
      histRun(100, SHA_A, "failure", T4, { attempt: 2 }), // old run's new attempt lands last
      histRun(300, SHA_B, "success", T3),
    ],
    jobs: [{ name: "verify", conclusion: "failure" }],
  });
  const res = await run({
    payload: payload({
      workflow_run: { id: 100, run_attempt: 2, conclusion: "failure", head_sha: SHA_A, updated_at: T4 },
    }),
    client,
    scope,
  });
  const update = res.applied.find((a) => a.type === "update" && a.issue === 42);
  assert.ok(update, "rerun treated as newest evidence, not stale");
  assert.equal(update.state.failure.runId, 100);
  assert.equal(update.state.failure.attempt, 2);
  assert.deepEqual(update.state.latest, { runId: 100, attempt: 2, updatedAt: T4 });
});

test("run: ambiguous-order success holds — never closes", async () => {
  const issue = managedIssue(42, failureState());
  const client = mockClient({
    issues: [{ number: 42, body: issue.body }],
    // equal updated_at on different runs → order unprovable
    history: [histRun(400, SHA_C, "failure", T2), histRun(200, SHA_B, "success", T2), histRun(100, SHA_A, "failure", T1)],
    compare: "ahead",
  });
  const res = await run({
    payload: payload({ workflow_run: { id: 200, conclusion: "success", head_sha: SHA_B, updated_at: T2 } }),
    client,
    scope,
  });
  assert.ok(!res.applied.some((a) => a.type === "close-recovered"));
  assert.ok(!client.calls.includes("closeIssue:#42"));
});

// (5) Pending replacement drops notifications: a queued workflow_run event
// can be superseded before the tracker sees it. History reconciliation must
// recover the dropped failure even when the incoming event is operational.
test("run: dropped failure notification is recovered from authoritative history", async () => {
  const issue = managedIssue(42, failureState());
  const client = mockClient({
    issues: [{ number: 42, body: issue.body }],
    history: [
      histRun(400, SHA_D, "failure", T4), // event dropped by pending replacement
      histRun(300, SHA_C, "cancelled", T3),
      histRun(100, SHA_A, "failure", T1),
    ],
    jobs: [{ name: "verify", conclusion: "failure" }],
  });
  const res = await run({
    payload: payload({ workflow_run: { id: 300, conclusion: "cancelled", head_sha: SHA_C, updated_at: T3 } }),
    client,
    scope,
  });
  const update = res.applied.find((a) => a.type === "update" && a.issue === 42);
  assert.ok(update, "dropped failure recovered");
  assert.equal(update.state.failure.runId, 400);
  assert.deepEqual(update.state.latest, { runId: 400, attempt: 1, updatedAt: T4 });
});

// (6) Ordering keys are atomic tuples — never field-wise maxima. A stored
// latest of (run 300, attempt 5) must not synthesize (run 400, attempt 5).
test("run: latest is adopted as one atomic tuple, never maxed per-field", async () => {
  const issue = managedIssue(
    42,
    failureState({ latest: { runId: 300, attempt: 5, updatedAt: T3 } }),
  );
  const client = mockClient({
    issues: [{ number: 42, body: issue.body }],
    history: [histRun(400, SHA_D, "failure", T4), histRun(300, SHA_B, "failure", T3, { attempt: 5 }), histRun(100, SHA_A, "failure", T1)],
    jobs: [],
  });
  const res = await run({
    payload: payload({ workflow_run: { id: 400, head_sha: SHA_D, updated_at: T4 } }),
    client,
    scope,
  });
  const update = res.applied.find((a) => a.type === "update" && a.issue === 42);
  assert.ok(update);
  assert.deepEqual(
    update.state.latest,
    { runId: 400, attempt: 1, updatedAt: T4 },
    "tuple adopted wholesale from the actual run — attempt is not carried over",
  );
});

// History runs must match this repo's workflow scope: foreign-repo or
// wrong-branch entries cannot become evidence.
test("run: out-of-scope history runs are ignored as evidence", async () => {
  const client = mockClient({
    issues: [],
    history: [
      histRun(400, SHA_D, "failure", T4, { branch: "release" }),
      histRun(300, SHA_C, "failure", T3, { repo: "fork/application" }),
      histRun(200, SHA_B, "success", T2, { event: "pull_request" }),
    ],
  });
  const res = await run({ payload: payload(), client, scope });
  assert.ok(res.applied.some((a) => a.type === "create"), "only the in-scope incoming run counts");
});

// (7) A NEWER run that has not completed yet (queued/in_progress/
// requested/waiting/pending/unknown status) is live evidence — its
// completion lies in the future, so an older success can never close.
test("run: newer in_progress run in history blocks close", async () => {
  const issue = managedIssue(42, failureState());
  const client = mockClient({
    issues: [{ number: 42, body: issue.body }],
    history: [
      histRun(300, SHA_C, null, T3, { status: "in_progress" }),
      histRun(200, SHA_B, "success", T2),
      histRun(100, SHA_A, "failure", T1),
    ],
    compare: "ahead",
    branchSha: SHA_A, // even with main == the failed sha, no close
  });
  const res = await run({
    payload: payload({ workflow_run: { id: 200, conclusion: "success", head_sha: SHA_B, updated_at: T2 } }),
    client,
    scope,
  });
  assert.ok(!res.applied.some((a) => a.type === "close-recovered"), "live run blocks close");
  assert.ok(!client.calls.includes("closeIssue:#42"), "issue stays open");
  assert.equal(res.effective.kind, "pending");
});

test("run: every non-completed status in history blocks close", async () => {
  const issue = managedIssue(42, failureState());
  for (const status of ["queued", "in_progress", "requested", "waiting", "pending", "made_up_status"]) {
    const client = mockClient({
      issues: [{ number: 42, body: issue.body }],
      history: [
        histRun(300, SHA_C, null, T3, { status }),
        histRun(200, SHA_B, "success", T2),
        histRun(100, SHA_A, "failure", T1),
      ],
      compare: "ahead",
      branchSha: SHA_C,
    });
    const res = await run({
      payload: payload({ workflow_run: { id: 200, conclusion: "success", head_sha: SHA_B, updated_at: T2 } }),
      client,
      scope,
    });
    assert.ok(!res.applied.some((a) => a.type === "close-recovered"), status);
    assert.ok(!client.calls.includes("closeIssue:#42"), status);
  }
});

test("run: an in_progress rerun of the failed run itself prevents close", async () => {
  const issue = managedIssue(42, failureState());
  const client = mockClient({
    issues: [{ number: 42, body: issue.body }],
    history: [
      histRun(100, SHA_A, null, T4, { attempt: 2, status: "in_progress" }), // rerun still live
      histRun(200, SHA_B, "success", T2),
    ],
    compare: "ahead",
    branchSha: SHA_A,
  });
  const res = await run({
    payload: payload({ workflow_run: { id: 200, conclusion: "success", head_sha: SHA_B, updated_at: T2 } }),
    client,
    scope,
  });
  assert.ok(!res.applied.some((a) => a.type === "close-recovered"));
  assert.ok(!client.calls.includes("closeIssue:#42"));
  const update = res.applied.find((a) => a.type === "update" && a.issue === 42);
  assert.ok(update, "live rerun is recorded, not closed");
  assert.equal(update.state.failure.runId, 100, "recorded failure preserved");
  assert.deepEqual(update.state.latest, { runId: 100, attempt: 2, updatedAt: T4 });
});

// (8) A history record that cannot be classified — missing scope fields,
// missing ordering fields, or a bare malformed object — is incomplete
// evidence: it blocks every close and never becomes success.
test("run: malformed history record holds — never closes", async () => {
  const issue = managedIssue(42, failureState());
  const client = mockClient({
    issues: [{ number: 42, body: issue.body }],
    history: [histRun(200, SHA_B, "success", T2), histRun(100, SHA_A, "failure", T1), {}],
    compare: "ahead",
    branchSha: SHA_C,
  });
  const res = await run({
    payload: payload({ workflow_run: { id: 200, conclusion: "success", head_sha: SHA_B, updated_at: T2 } }),
    client,
    scope,
  });
  assert.ok(!res.applied.some((a) => a.type === "close-recovered"), "unclassifiable record blocks close");
  assert.ok(!client.calls.includes("closeIssue:#42"));
  const update = res.applied.find((a) => a.type === "update" && a.issue === 42);
  assert.ok(update, "held success is recorded, not closed");
  assert.equal(update.state.failure.runId, 100);
});

test("run: every missing-essential-field history record holds close", async () => {
  const issue = managedIssue(42, failureState());
  const variants = [
    (r) => ({ ...r, id: undefined }),            // no run id
    (r) => ({ ...r, updated_at: undefined }),    // no ordering timestamp
    (r) => ({ ...r, run_attempt: undefined }),   // no attempt
    (r) => ({ ...r, head_branch: undefined }),   // branch unverifiable
    (r) => ({ ...r, head_repository: undefined }),// repo unverifiable
    (r) => ({ ...r, event: undefined }),         // event unverifiable
    (r) => ({ ...r, status: undefined }),        // completed? unverifiable
    (r) => ({ ...r, path: undefined, name: undefined }), // workflow unverifiable
    () => null,
    () => "garbage",
  ];
  for (const make of variants) {
    const client = mockClient({
      issues: [{ number: 42, body: issue.body }],
      history: [
        make(histRun(300, SHA_C, null, T3)),
        histRun(200, SHA_B, "success", T2),
        histRun(100, SHA_A, "failure", T1),
      ],
      compare: "ahead",
      branchSha: SHA_C,
    });
    const res = await run({
      payload: payload({ workflow_run: { id: 200, conclusion: "success", head_sha: SHA_B, updated_at: T2 } }),
      client,
      scope,
    });
    assert.ok(!res.applied.some((a) => a.type === "close-recovered"), JSON.stringify(make(histRun(300, SHA_C, null, T3))));
    assert.ok(!client.calls.includes("closeIssue:#42"));
  }
});

test("run: non-array history response throws — missing evidence is fail-closed", async () => {
  const issue = managedIssue(42, failureState());
  const client = mockClient({ issues: [{ number: 42, body: issue.body }], history: null });
  await assert.rejects(
    run({
      payload: payload({ workflow_run: { id: 200, conclusion: "success", head_sha: SHA_B, updated_at: T2 } }),
      client,
      scope,
    }),
    /run history unavailable/,
  );
  assert.ok(!client.calls.includes("closeIssue:#42"));
});

// Unclassifiable evidence also prevents resolved-suppression: it could
// hide a newer failure, so the real failure evidence still files.
test("run: unclassifiable history prevents stale-failure suppression — issue files", async () => {
  const client = mockClient({
    issues: [],
    history: [histRun(200, SHA_B, "success", T2), histRun(100, SHA_A, "failure", T1), {}],
    compare: "ahead",
  });
  const res = await run({ payload: payload(), client, scope }); // delayed failure 100
  assert.ok(res.applied.some((a) => a.type === "create"), "incomplete evidence cannot prove resolution");
});

// A live pending run does NOT undo proven coverage — the stale failure
// stays suppressed and the pending run reconciles on its own completion
// event.
test("run: pending run does not resurrect a resolved stale failure", async () => {
  const client = mockClient({
    issues: [],
    history: [
      histRun(300, SHA_C, null, T3, { status: "queued" }),
      histRun(200, SHA_B, "success", T2),
      histRun(100, SHA_A, "failure", T1),
    ],
    compare: "ahead",
  });
  const res = await run({ payload: payload(), client, scope });
  assert.ok(res.applied.every((a) => a.type === "noop"));
  assert.ok(!client.calls.some((c) => c.startsWith("createIssue")));
});

// An unknown conclusion on a COMPLETED run is operational — never success.
test("run: unknown conclusion on a completed run blocks close", async () => {
  const issue = managedIssue(42, failureState());
  const client = mockClient({
    issues: [{ number: 42, body: issue.body }],
    history: [
      histRun(300, SHA_C, "inconclusive", T3),
      histRun(200, SHA_B, "success", T2),
      histRun(100, SHA_A, "failure", T1),
    ],
    compare: "ahead",
    branchSha: SHA_C,
  });
  const res = await run({
    payload: payload({ workflow_run: { id: 200, conclusion: "success", head_sha: SHA_B, updated_at: T2 } }),
    client,
    scope,
  });
  assert.ok(!res.applied.some((a) => a.type === "close-recovered"));
  assert.ok(!client.calls.includes("closeIssue:#42"));
  assert.equal(res.effective.kind, "operational");
});

// Clearly out-of-scope records stay excluded — they never hold a valid
// close back (the fail-closed net must not over-block).
test("run: definite out-of-scope records do not block a valid close", async () => {
  const issue = managedIssue(42, failureState());
  const client = mockClient({
    issues: [{ number: 42, body: issue.body }],
    history: [
      histRun(400, SHA_D, null, T4, { status: "in_progress", branch: "release" }),
      histRun(401, SHA_D, null, T4, { repo: "fork/application" }),
      histRun(402, SHA_D, "success", T4, { event: "pull_request" }),
      { ...histRun(403, SHA_D, "success", T4), path: ".github/workflows/other.yml" },
      histRun(200, SHA_B, "success", T2),
      histRun(100, SHA_A, "failure", T1),
    ],
    compare: "ahead",
    branchSha: SHA_C,
  });
  const res = await run({
    payload: payload({ workflow_run: { id: 200, conclusion: "success", head_sha: SHA_B, updated_at: T2 } }),
    client,
    scope,
  });
  assert.ok(res.applied.some((a) => a.type === "close-recovered"), "excluded records leave the close intact");
  assert.ok(client.calls.includes("closeIssue:#42"));
});

// (9) Attempt-level evidence: the runs list carries only each run's LATEST
// attempt, so per-id merging + per-id marker suppression can erase the
// recorded failure attempt (newestFailure = null → compare-failure:
// unavailable → the issue can never auto-close). The recorded failure
// attempt must survive as distinct evidence so a same-id rerun success
// can close its own failed attempt (R6 rerun recovery).
test("run: same-id rerun success closes the recorded failure attempt", async () => {
  const issue = managedIssue(42, failureState()); // failure run 100 attempt 1 @ SHA_A
  const client = mockClient({
    issues: [{ number: 42, body: issue.body }],
    history: [histRun(100, SHA_A, "success", T4, { attempt: 2 })], // list shows latest attempt only
    compareMap: { [`${SHA_A}...${SHA_A}`]: "identical" },
    branchSha: SHA_A,
  });
  const res = await run({
    payload: payload({ workflow_run: { id: 100, run_attempt: 2, conclusion: "success", head_sha: SHA_A, updated_at: T4 } }),
    client,
    scope,
  });
  assert.ok(res.applied.some((a) => a.type === "close-recovered"), "rerun success closes its own failed attempt");
  assert.ok(client.calls.includes("closeIssue:#42"));
});

// A rerun on a different sha still requires commit coverage of the failed
// revision — different-sha close is allowed only when compare covers.
test("run: same-id rerun on a different sha closes only with coverage", async () => {
  const issue = managedIssue(42, failureState());
  const covered = mockClient({
    issues: [{ number: 42, body: issue.body }],
    history: [histRun(100, SHA_D, "success", T4, { attempt: 2 })],
    compareMap: { [`${SHA_A}...${SHA_D}`]: "ahead", [`${SHA_D}...${SHA_D}`]: "identical" },
    branchSha: SHA_D,
  });
  const res = await run({
    payload: payload({ workflow_run: { id: 100, run_attempt: 2, conclusion: "success", head_sha: SHA_D, updated_at: T4 } }),
    client: covered,
    scope,
  });
  assert.ok(res.applied.some((a) => a.type === "close-recovered"), "covered different-sha rerun closes");

  const uncovered = mockClient({
    issues: [{ number: 42, body: issue.body }],
    history: [histRun(100, SHA_D, "success", T4, { attempt: 2 })],
    compareMap: { [`${SHA_A}...${SHA_D}`]: "diverged" },
    branchSha: SHA_D,
  });
  const res2 = await run({
    payload: payload({ workflow_run: { id: 100, run_attempt: 2, conclusion: "success", head_sha: SHA_D, updated_at: T4 } }),
    client: uncovered,
    scope,
  });
  assert.ok(!res2.applied.some((a) => a.type === "close-recovered"), "diverged sha never closes");
  assert.ok(!uncovered.calls.includes("closeIssue:#42"));
});

// Same-id rerun that fails again updates the recorded attempt; cancelled /
// in-progress reruns hold — the recorded failure attempt is never closed
// by them and never lost.
test("run: same-id rerun failure updates the recorded attempt", async () => {
  const issue = managedIssue(42, failureState());
  const client = mockClient({
    issues: [{ number: 42, body: issue.body }],
    history: [histRun(100, SHA_A, "failure", T4, { attempt: 2 })],
    jobs: [{ name: "verify", conclusion: "failure" }],
  });
  const res = await run({
    payload: payload({ workflow_run: { id: 100, run_attempt: 2, conclusion: "failure", head_sha: SHA_A, updated_at: T4 } }),
    client,
    scope,
  });
  const update = res.applied.find((a) => a.type === "update" && a.issue === 42);
  assert.ok(update);
  assert.equal(update.state.failure.runId, 100);
  assert.equal(update.state.failure.attempt, 2);
});

test("run: same-id rerun cancelled holds the recorded failure attempt", async () => {
  const issue = managedIssue(42, failureState());
  const client = mockClient({
    issues: [{ number: 42, body: issue.body }],
    history: [histRun(100, SHA_A, "cancelled", T4, { attempt: 2 })],
    compare: "identical",
    branchSha: SHA_A,
  });
  const res = await run({
    payload: payload({ workflow_run: { id: 100, run_attempt: 2, conclusion: "cancelled", head_sha: SHA_A, updated_at: T4 } }),
    client,
    scope,
  });
  assert.ok(!res.applied.some((a) => a.type === "close-recovered"));
  assert.ok(!client.calls.includes("closeIssue:#42"));
  const update = res.applied.find((a) => a.type === "update" && a.issue === 42);
  assert.ok(update);
  assert.equal(update.state.failure.runId, 100, "failure attempt preserved");
});

test("run: same-id rerun in progress holds the recorded failure attempt", async () => {
  const issue = managedIssue(42, failureState());
  const client = mockClient({
    issues: [{ number: 42, body: issue.body }],
    history: [histRun(100, SHA_A, null, T4, { attempt: 2, status: "in_progress" })],
    compare: "identical",
    branchSha: SHA_A,
  });
  const res = await run({
    payload: payload({ workflow_run: { id: 200, conclusion: "success", head_sha: SHA_B, updated_at: T2 } }),
    client,
    scope,
  });
  assert.ok(!res.applied.some((a) => a.type === "close-recovered"));
  assert.ok(!client.calls.includes("closeIssue:#42"));
});

// A success on a DIFFERENT, older run can never close the recorded
// failure attempt — attempt-level preservation must not weaken ordering.
test("run: older different-run success does not close the recorded attempt", async () => {
  const issue = managedIssue(42, failureState());
  const client = mockClient({
    issues: [{ number: 42, body: issue.body }],
    history: [histRun(50, SHA_B, "success", "2026-11-04T00:00:00Z")],
    compare: "ahead",
    branchSha: SHA_C,
  });
  const res = await run({
    payload: payload({ workflow_run: { id: 50, conclusion: "success", head_sha: SHA_B, updated_at: "2026-11-04T00:00:00Z" } }),
    client,
    scope,
  });
  assert.ok(!res.applied.some((a) => a.type === "close-recovered"));
  assert.ok(!client.calls.includes("closeIssue:#42"));
});

// Attempt preservation is per (id, attempt) — an unrelated newer failure
// run still dominates a same-id success.
test("run: same-id success does not close while a newer different-run failure exists", async () => {
  const issue = managedIssue(42, failureState());
  const client = mockClient({
    issues: [{ number: 42, body: issue.body }],
    history: [
      histRun(100, SHA_A, "success", T4, { attempt: 2 }),
      histRun(300, SHA_B, "failure", T3),
    ],
    compareMap: { [`${SHA_B}...${SHA_A}`]: "behind" },
    branchSha: SHA_B,
  });
  const res = await run({
    payload: payload({ workflow_run: { id: 100, run_attempt: 2, conclusion: "success", head_sha: SHA_A, updated_at: T4 } }),
    client,
    scope,
  });
  assert.ok(!res.applied.some((a) => a.type === "close-recovered"));
  assert.ok(!client.calls.includes("closeIssue:#42"));
  const update = res.applied.find((a) => a.type === "update" && a.issue === 42);
  assert.equal(update?.state.failure.runId, 300, "newest failure is the unrelated run");
});

// ------------------------------------------------------- reconcile mode ---
// Issue #368 notification-gap fill: GITHUB_TOKEN-dispatched `ci` completions
// fire no workflow_run event, so a second entry runs the SAME evaluator with
// no event payload. `run({payload: null, reconcile: true})` must reconcile
// purely from authoritative history + marker state — identical fail-closed
// contract, no event candidate.

// The #375 incident shape: tracker opened the issue on a real failure, the
// scheduler's bot dispatch then succeeded with no event — reconcile closes
// it from authoritative history alone.
test("reconcile: bot success in history closes the open failure issue", async () => {
  const issue = managedIssue(42, failureState());
  const client = mockClient({
    issues: [{ number: 42, body: issue.body }],
    history: [histRun(200, SHA_B, "success", T2, { event: "workflow_dispatch" }), histRun(100, SHA_A, "failure", T1)],
    compare: "ahead",
    branchSha: SHA_B,
  });
  const res = await run({ payload: null, reconcile: true, client, scope });
  assert.equal(res.classified.kind, "reconcile");
  assert.ok(res.applied.some((a) => a.type === "close-recovered" && a.issue === 42));
  assert.ok(client.calls.includes("closeIssue:#42"));
});

// The gap is symmetric: a bot-dispatched FAILURE also fires no event —
// reconcile must file it even though no payload ever arrived.
test("reconcile: unresolved bot failure in history creates an issue", async () => {
  const client = mockClient({
    issues: [],
    history: [histRun(300, SHA_C, "failure", T3, { event: "workflow_dispatch" })],
    jobs: [{ name: "verify", conclusion: "failure" }],
  });
  const res = await run({ payload: null, reconcile: true, client, scope });
  assert.equal(res.classified.kind, "reconcile");
  assert.ok(res.applied.some((a) => a.type === "create" && a.issue === 500));
  assert.deepEqual(client.proofCalls, [300]);
});

test("reconcile: success-only history with no issue is a noop", async () => {
  const client = mockClient({
    issues: [],
    history: [histRun(200, SHA_B, "success", T2, { event: "workflow_dispatch" })],
  });
  const res = await run({ payload: null, reconcile: true, client, scope });
  assert.equal(res.classified.kind, "reconcile");
  assert.ok(res.applied.every((a) => a.type === "noop"));
  assert.ok(!client.calls.some((c) => c.startsWith("createIssue")));
});

// Reconcile must not smuggle in an event candidate — a payload-less run has
// no `status:"completed"` self-evidence, only history + marker.
test("reconcile: live pending run in history still blocks close", async () => {
  const issue = managedIssue(42, failureState());
  const client = mockClient({
    issues: [{ number: 42, body: issue.body }],
    history: [
      histRun(400, SHA_C, null, T4, { status: "in_progress", event: "workflow_dispatch" }),
      histRun(200, SHA_B, "success", T2),
      histRun(100, SHA_A, "failure", T1),
    ],
    compare: "ahead",
    branchSha: SHA_B,
  });
  const res = await run({ payload: null, reconcile: true, client, scope });
  assert.ok(!res.applied.some((a) => a.type === "close-recovered"));
  assert.ok(!client.calls.includes("closeIssue:#42"));
});

test("reconcile: unclassifiable history record blocks close", async () => {
  const issue = managedIssue(42, failureState());
  const client = mockClient({
    issues: [{ number: 42, body: issue.body }],
    history: [{ garbage: true }, histRun(200, SHA_B, "success", T2), histRun(100, SHA_A, "failure", T1)],
    compare: "ahead",
    branchSha: SHA_B,
  });
  const res = await run({ payload: null, reconcile: true, client, scope });
  assert.ok(!res.applied.some((a) => a.type === "close-recovered"));
  assert.ok(!client.calls.includes("closeIssue:#42"));
});

test("reconcile: history API failure propagates", async () => {
  const client = mockClient({ failOn: "getRunHistory" });
  await assert.rejects(run({ payload: null, reconcile: true, client, scope }), /getRunHistory/);
});

test("reconcile: unavailable branch head on a close candidate propagates", async () => {
  const issue = managedIssue(42, failureState());
  const client = mockClient({
    issues: [{ number: 42, body: issue.body }],
    history: [histRun(200, SHA_B, "success", T2), histRun(100, SHA_A, "failure", T1)],
    compare: "ahead",
    failOn: "getBranchHead",
  });
  await assert.rejects(run({ payload: null, reconcile: true, client, scope }), /getBranchHead/);
  assert.ok(!client.calls.includes("closeIssue:#42"));
});


// Event mode boundary: a file that parses but is not a webhook object is
// corrupt input, not a valid skip — it must error rather than silently noop.
test("event mode: non-object payload is a hard error, not a skip", async () => {
  for (const bad of [null, "completed", 42, []]) {
    await assert.rejects(
      run({ payload: bad, client: mockClient({ history: [] }), scope }),
      /requires a JSON object event payload/,
    );
  }
});

// ------------------------------------------- consumer-verify scope (#294) --
//
// The tracker now watches TWO workflows. These tests pin the scope
// isolation contract: a `consumer-verify` completion is evidence ONLY for
// the consumer-verify scope (repo × workflow × branch marker + title), a
// `ci` payload can never feed it, and vice versa. consumer-verify is
// dispatch-only, so its allowed events collapse to workflow_dispatch in
// practice — the shared ALLOWED_EVENTS allowlist still applies unchanged.

const cvScope = {
  ...scope,
  title: undefined,
  workflow: "consumer-verify",
  workflowFile: "consumer-verify.yml",
};

function cvPayload(overrides = {}) {
  return payload({
    workflow_run: {
      name: "consumer-verify",
      path: ".github/workflows/consumer-verify.yml",
      event: "workflow_dispatch",
      ...(overrides.workflow_run ?? {}),
    },
    ...rest(overrides),
  });
}

test("issueTitle: ci keeps the historical title, consumer-verify gets its own", () => {
  assert.equal(issueTitle(scope), "[CI failure][main] Full CI failed");
  assert.equal(issueTitle(cvScope), "[CI failure][main] consumer-verify failed");
  // Unknown workflow names fall back to the sanitized workflow id — never
  // to another scope's title.
  assert.equal(
    issueTitle({ ...scope, workflow: "mystery-ci", branch: "main", title: undefined }),
    "[CI failure][main] mystery-ci failed",
  );
});

test("classifyRun: consumer-verify scope accepts its own dispatch run", () => {
  const c = classifyRun(cvPayload(), cvScope);
  assert.equal(c.kind, "failure");
  assert.equal(c.run.id, 100);
});

test("classifyRun: cross-scope payloads are skipped, never evidence", () => {
  // A consumer-verify completion must not feed the ci scope…
  assert.equal(classifyRun(cvPayload(), scope).kind, "skip");
  // …and a ci completion must not feed the consumer-verify scope.
  assert.equal(classifyRun(payload(), cvScope).kind, "skip");
});

test("classifyRun: workflow identity fields must match the scope", () => {
  // Same workflow name but a different file path → skip.
  assert.equal(
    classifyRun(
      payload({ workflow_run: { path: ".github/workflows/ci-copy.yml" } }),
      scope,
    ).kind,
    "skip",
  );
  // Same file path but a renamed workflow → skip.
  assert.equal(
    classifyRun(payload({ workflow_run: { name: "ci-renamed" } }), scope).kind,
    "skip",
  );
  // No identity fields at all → malformed, skip (reconcile heals).
  assert.equal(
    classifyRun(
      payload({ workflow_run: { name: null, path: null } }),
      scope,
    ).kind,
    "skip",
  );
  // A matching name alone is sufficient identity (path may be absent).
  assert.equal(
    classifyRun(payload({ workflow_run: { path: null } }), scope).kind,
    "failure",
  );
});

test("classifyHistoryRecord: consumer-verify history is in-scope only for its own scope", () => {
  const cv = histRun(200, SHA_B, "failure", T2, {
    event: "workflow_dispatch",
    wfname: "consumer-verify",
    wfpath: ".github/workflows/consumer-verify.yml",
  });
  // In scope for consumer-verify…
  const inScope = classifyHistoryRecord(cv, cvScope);
  assert.equal(inScope.disposition, "in");
  // …out of scope for ci (proven exclusion, not unknown).
  assert.equal(classifyHistoryRecord(cv, scope).disposition, "out");
  // And ci history is out of scope for consumer-verify.
  assert.equal(
    classifyHistoryRecord(histRun(100, SHA_A, "failure", T1), cvScope).disposition,
    "out",
  );
});

test("run: consumer-verify failure creates its own scoped issue", async () => {
  const client = mockClient({
    history: [
      histRun(200, SHA_B, "failure", T2, {
        event: "workflow_dispatch",
        wfname: "consumer-verify",
        wfpath: ".github/workflows/consumer-verify.yml",
      }),
    ],
    jobs: [{ name: "audiolens", conclusion: "failure" }],
  });
  const res = await run({ payload: cvPayload(), client, scope: cvScope });
  const create = res.applied.find((a) => a.type === "create");
  assert.ok(create, "consumer-verify failure must file an issue");
  assert.ok(client.calls.includes("createIssue:[CI failure][main] consumer-verify failed"));
  // The marker scope pins the workflow so ci-scope issues stay foreign.
  assert.equal(create.state.failure.runId, 200);
});

test("run: a ci-scoped managed issue is foreign to the consumer-verify scope", async () => {
  // An open issue carrying the ci marker must not be adopted, updated, or
  // closed by a consumer-verify evaluation — scopes never share issues.
  const ciIssue = managedIssue(42, failureState());
  const client = mockClient({
    issues: [{ number: 42, body: ciIssue.body }],
    history: [
      histRun(200, SHA_B, "failure", T2, {
        event: "workflow_dispatch",
        wfname: "consumer-verify",
        wfpath: ".github/workflows/consumer-verify.yml",
      }),
    ],
    jobs: [{ name: "synvelis", conclusion: "failure" }],
  });
  const res = await run({ payload: cvPayload(), client, scope: cvScope });
  assert.ok(res.applied.some((a) => a.type === "create"), "new scoped issue expected");
  assert.ok(!client.calls.some((c) => c.startsWith("updateIssue:#42")));
  assert.ok(!client.calls.some((c) => c.startsWith("closeIssue:#42")));
});

test("run: consumer-verify cancelled run is operational — no issue", async () => {
  // `cancelled` is neither pass nor fail: it must not create an issue and
  // must not count as recovery either.
  const client = mockClient({ history: [] });
  const res = await run({
    payload: cvPayload({ workflow_run: { conclusion: "cancelled" } }),
    client,
    scope: cvScope,
  });
  assert.ok(!res.applied.some((a) => a.type === "create" || a.type === "update"));
  assert.ok(!client.calls.some((c) => c.startsWith("createIssue:")));
});

test("run: consumer-verify reconcile recovers a dropped dispatch notification", async () => {
  // daily-ci dispatches consumer-verify with GITHUB_TOKEN → no
  // workflow_run event fires. Reconcile must still file the failure from
  // authoritative history alone.
  const client = mockClient({
    history: [
      histRun(200, SHA_B, "failure", T2, {
        event: "workflow_dispatch",
        wfname: "consumer-verify",
        wfpath: ".github/workflows/consumer-verify.yml",
      }),
    ],
    jobs: [{ name: "audiolens", conclusion: "failure" }],
  });
  const res = await run({ payload: null, reconcile: true, client, scope: cvScope });
  assert.equal(res.mode, "reconcile");
  assert.ok(res.applied.some((a) => a.type === "create"));
  assert.ok(client.calls.includes("createIssue:[CI failure][main] consumer-verify failed"));
});

test("run: consumer-verify success newer than failure closes the scoped issue", async () => {
  const cvState = failureState({
    latest: { runId: 200, attempt: 1, updatedAt: T2 },
    failure: {
      ...failureState().failure,
      sha: SHA_B,
      runId: 200,
      attempt: 1,
      updatedAt: T2,
      runUrl: runUrl(200),
      firstSha: SHA_B,
      firstAt: T2,
      lastAt: T2,
    },
    history: [{ kind: "failure", runId: 200, attempt: 1, updatedAt: T2, sha: SHA_B, conclusion: "failure", at: T2 }],
  });
  const cvIssueScope = { workflow: "consumer-verify", workflowFile: "consumer-verify.yml" };
  const issue = managedIssue(42, cvState, cvIssueScope);
  const client = mockClient({
    issues: [{ number: 42, body: issue.body }],
    history: [
      histRun(201, SHA_C, "success", T3, {
        event: "workflow_dispatch",
        wfname: "consumer-verify",
        wfpath: ".github/workflows/consumer-verify.yml",
      }),
      histRun(200, SHA_B, "failure", T2, {
        event: "workflow_dispatch",
        wfname: "consumer-verify",
        wfpath: ".github/workflows/consumer-verify.yml",
      }),
    ],
    compare: "ahead",
    branchSha: SHA_C,
  });
  const res = await run({
    payload: cvPayload({ workflow_run: { id: 201, conclusion: "success", head_sha: SHA_C, updated_at: T3 } }),
    client,
    scope: cvScope,
  });
  const close = res.applied.find((a) => a.type === "close-recovered" && a.issue === 42);
  assert.ok(close, "newer covering success must close the consumer-verify issue");
  assert.ok(client.calls.includes("closeIssue:#42"));
});

test("run: native raw-success with missing mandatory job is recorded as failure, not recovery", async () => {
  const incomplete = proofJobs().filter((j) => j.name !== "compile");
  const client = mockClient({
    history: [histRun(200, SHA_C, "success", T2)],
    attemptJobs: { 200: incomplete },
  });
  const outcome = await run({ reconcile: true, client, scope });
  assert.ok(outcome.applied.some((a) => a.type === "create"));
  assert.ok(outcome.actions.find((a) => a.type === "create").state.failure.jobs.some((j) =>
    j.name.includes("compile: expected lane missing")));
  assert.ok(!outcome.applied.some((a) => a.type === "close-recovered"));
});

test("run: only optional Mac cancellation does not file or close; actual Mac failure files", async () => {
  const optional = proofJobs();
  const mac = optional.find((j) => j.name === "platform-preview");
  Object.assign(mac, { conclusion: "cancelled", steps: [] });
  for (const reconcile of [true, false]) {
    const client = mockClient({
      history: [histRun(100, SHA_A, "failure", T1, { event: "workflow_dispatch" })],
      attemptJobs: { 100: optional },
    });
    const outcome = await run({
      reconcile, ...(reconcile ? {} : { payload: payload({ workflow_run: { event: "workflow_dispatch" } }) }),
      client, scope,
    });
    assert.ok(!outcome.applied.some((a) => a.type === "create" || a.type === "close-recovered"));
  }
  mac.conclusion = "failure";
  const client = mockClient({ history: [histRun(100, SHA_A, "failure", T1)], attemptJobs: { 100: optional } });
  assert.ok((await run({ reconcile: true, client, scope })).applied.some((a) => a.type === "create"));
});

test("event and reconcile: optional runner startup interruption neither files nor recovers; concrete failures still file", async () => {
  for (const reconcile of [false, true]) {
    for (const nested of ["startup_failure", "failure", "timed_out"]) {
      const jobs = macOnlyAttempt();
      jobs.find(j => j.name === "platform-preview").steps = [{ name: "Start", conclusion: nested }];
      for (const tracked of [false, true]) {
        const client = mockClient({
          history: [histRun(200, SHA_B, "failure", T2)],
          attemptJobs: { 200: jobs }, issues: tracked ? [managedIssue(42, failureState())] : [],
          branchSha: SHA_B,
        });
        const outcome = await run({ scope, client, reconcile, ...(reconcile ? {} : {
          payload: payload({ workflow_run: { id: 200, head_sha: SHA_B, updated_at: T2 } }),
        }) });
        if (nested === "startup_failure") assert.deepEqual(outcome.effective.run.optionalNotRunJobs, ["platform-preview"]);
        assert.equal(outcome.applied.some(a => a.type === "create"), !tracked && nested !== "startup_failure");
        assert.ok(!outcome.applied.some(a => a.type === "close-recovered"));
      }
    }
  }
});

test("run: unavailable Full CI attempt API never writes a failure issue or closes one", async () => {
  const client = mockClient({ history: [histRun(200, SHA_C, "success", T2)], failOn: "getFullCiAttempt" });
  await assert.rejects(run({ reconcile: true, client, scope }), /Jobs API unavailable/);
  assert.ok(!client.calls.some((c) => /createIssue|updateIssue|closeIssue/.test(c)));
});

test("run: newest certified success may close an older failure without reading expired jobs", async () => {
  const existing = managedIssue(42, failureState());
  const latest = proofJobs();
  Object.assign(latest.find((j) => j.name === "platform-preview"), { conclusion: "cancelled", steps: [] });
  const client = mockClient({
    issues: [existing], history: [histRun(100, SHA_A, "failure", T1), histRun(200, SHA_C, "success", T2)],
    branchSha: SHA_C, attemptJobs: { 200: latest, 100: "expired" },
  });
  const outcome = await run({ reconcile: true, client, scope });
  assert.ok(outcome.applied.some((a) => a.type === "close-recovered"));
});

function macOnlyAttempt() {
  const jobs = proofJobs();
  Object.assign(jobs.find((j) => j.name === "platform-preview"), { conclusion: "cancelled", steps: [] });
  return jobs;
}

test("reconcile: three consecutive raw failures due only to optional Mac never file an issue", async () => {
  const client = mockClient({
    history: [histRun(100, SHA_A, "failure", T1), histRun(200, SHA_B, "failure", T2), histRun(300, SHA_C, "failure", T3)],
    attemptJobs: { 100: macOnlyAttempt(), 200: macOnlyAttempt(), 300: macOnlyAttempt() },
  });
  const outcome = await run({ reconcile: true, client, scope });
  assert.deepEqual(client.proofCalls, [300, 200, 100]);
  assert.ok(outcome.applied.every((a) => a.type === "noop"));
});

test("reconcile: repeated Mac-only outcomes cannot mask the older actual failure", async () => {
  const real = proofJobs();
  real.find((j) => j.name === "compile").conclusion = "failure";
  const client = mockClient({
    history: [histRun(100, SHA_A, "failure", T1), histRun(200, SHA_B, "failure", T2), histRun(300, SHA_C, "failure", T3)],
    attemptJobs: { 100: real, 200: macOnlyAttempt(), 300: macOnlyAttempt() },
  });
  const outcome = await run({ reconcile: true, client, scope });
  assert.equal(outcome.actions.find((a) => a.type === "create")?.state.failure.runId, 100);
});

test("reconcile: newer certified success on an unrelated SHA cannot turn an unchecked old outcome into a failure", async () => {
  const history = [histRun(100, SHA_A, "failure", T1), histRun(300, SHA_C, "success", T3)];
  const client = mockClient({
    history, compareMap: { [`${SHA_A}...${SHA_C}`]: "diverged" },
    attemptJobs: { 100: macOnlyAttempt(), 300: proofJobs() },
  });
  const r = await run({ reconcile: true, client, scope });
  assert.deepEqual(client.proofCalls, [300, 100]);
  assert.ok(r.applied.every((a) => a.type === "noop"));

  const real = proofJobs();
  real.find((j) => j.name === "platform-preview").conclusion = "failure";
  const actual = mockClient({ history, compareMap: { [`${SHA_A}...${SHA_C}`]: "diverged" }, attemptJobs: { 100: real, 300: proofJobs() } });
  const actualResult = await run({ reconcile: true, client: actual, scope });
  assert.equal(actualResult.actions.find((a) => a.type === "create")?.state.failure.runId, 100);
});

test("reconcile: an exhausted proof scan defers without create, update or close", async () => {
  const history = Array.from({ length: 14 }, (_, i) => histRun(100 + i, SHA_A, "failure",
    new Date(Date.parse(T1) + i * 60_000).toISOString()));
  const attemptJobs = Object.fromEntries(history.map((r) => [r.id, macOnlyAttempt()]));
  const client = mockClient({ issues: [managedIssue(42, failureState())], history, attemptJobs });
  const outcome = await run({ reconcile: true, client, scope });
  assert.equal(client.proofCalls.length, 12);
  assert.deepEqual(outcome.applied, [{ type: "noop", reason: "full-ci-proof-budget:held" }]);
  assert.ok(!client.calls.some((name) => /createIssue|updateIssue|closeIssue/.test(name)));
});

test("reconcile: raw success with every required job skipped becomes a new failure", async () => {
  const allSkipped = proofJobs().map((j) => ({ ...j, conclusion: "skipped", steps: [] }));
  const client = mockClient({ history: [histRun(300, SHA_C, "success", T3)], attemptJobs: { 300: allSkipped } });
  const outcome = await run({ reconcile: true, client, scope });
  assert.equal(outcome.actions.find((a) => a.type === "create")?.state.failure.runId, 300);
});

test("reconcile: an unverified old summary failure is not a new issue but a known marker can still close", async () => {
  const old = macOnlyAttempt().map((j) => ({ ...j, steps: [] }));
  old.push({ name: "ci-summary", conclusion: "failure", steps: [{ name: "Evaluate ci-summary verdict", conclusion: "failure" }] });
  const history = [histRun(100, SHA_A, "failure", T1)];
  const rootless = mockClient({ history, attemptJobs: { 100: old } });
  const r = await run({ reconcile: true, client: rootless, scope });
  assert.ok(r.applied.every((a) => a.type === "noop"));
  const tracked = mockClient({
    issues: [managedIssue(42, failureState())],
    history: [...history, histRun(200, SHA_C, "success", T2)],
    attemptJobs: { 100: "expired", 200: proofJobs() },
  });
  const recovered = await run({ reconcile: true, client: tracked, scope });
  assert.ok(recovered.applied.some((a) => a.type === "close-recovered"));
  assert.deepEqual(tracked.proofCalls, [200]);
});

test("reconcile: covering one older revision cannot suppress a proven divergent older failure", async () => {
  const history = [histRun(100, SHA_A, "failure", T1), histRun(200, SHA_B, "failure", T2), histRun(300, SHA_C, "success", T3)];
  const real = proofJobs();
  real.find((j) => j.name === "system-test").conclusion = "failure";
  const client = mockClient({
    history, compareMap: { [`${SHA_A}...${SHA_C}`]: "diverged", [`${SHA_B}...${SHA_C}`]: "ahead" },
    attemptJobs: { 100: real, 200: macOnlyAttempt(), 300: proofJobs() },
  });
  const result = await run({ reconcile: true, client, scope });
  assert.equal(result.actions.find((a) => a.type === "create")?.state.failure.runId, 100);
});


test("tracker defaults to a read-only shadow plan without even creating a label", async () => {
  const client = mockClient();
  const result = await runTracker({ payload: payload(), client, scope, proof: proofFor(scope) });
  assert.equal(result.dryRun, true);
  assert.equal(result.actions.find((a) => a.type === "create").state.failure.runId, 100);
  assert.deepEqual(result.applied, []);
  assert.ok(!client.calls.some((c) => /ensureLabel|createIssue|updateIssue|addComment|closeIssue/.test(c)));
});

test("dry-run can plan a recovery without commenting or changing the Issue", async () => {
  const client = mockClient({
    issues: [managedIssue(42, failureState())],
    history: [histRun(300, SHA_B, "success", T3), histRun(100, SHA_A, "failure", T1)],
    branchSha: SHA_B,
  });
  const result = await runTracker({ reconcile: true, client, scope, proof: proofFor(scope) });
  assert.ok(result.actions.some((a) => a.type === "close-recovered" && a.issue === 42));
  assert.deepEqual(result.applied, []);
  assert.ok(!client.calls.some((c) => /ensureLabel|createIssue|updateIssue|addComment|closeIssue/.test(c)));
});

test("reconcile supports explicit schedule events, workflow and branch without product constants", async () => {
  const custom = createTrackerScope({ repo: REPO, workflow: "Nightly Tests", workflowFile: "nightly.yaml", branch: "release/v2",
    allowedEvents: ["schedule"], label: "nightly failure" });
  const history = [histRun(400, SHA_B, "failure", T3, {
    event: "schedule", branch: custom.branch, wfname: custom.workflow, wfpath: ".github/workflows/nightly.yaml",
  })];
  const client = mockClient({ history });
  const result = await runTracker({ reconcile: true, client, scope: custom, proof: proofFor(custom) });
  assert.equal(result.actions.find((a) => a.type === "create")?.state.failure.runId, 400);
  assert.equal(issueTitle(custom), "[CI failure][release/v2] Nightly Tests failed");
  await assert.rejects(runTracker({ reconcile: true, client, scope: custom, proof: proofFor(scope) }), /same workflow file/);
});

test("diagnostic Jobs API reads exactly the run attempt via bounded gh arguments", async () => {
  const calls = [];
  const client = makeGhClient({ repo: REPO, proof: proofFor(scope), execFile(file, args) {
    calls.push([file, ...args]);
    return "";
  } });
  await client.getRunJobs(17, 3);
  assert.deepEqual(calls[0].slice(0, 3), ["gh", "api", "repos/example/application/actions/runs/17/attempts/3/jobs?per_page=100"]);
  await assert.rejects(client.getRunJobs(17), /run ID and attempt/);
  assert.equal(calls.length, 1);
});

test("GitHub path @revision is allowed only on the same workflow path", () => {
  const found = ".github/workflows/ci.yml@refs/heads/main";
  assert.equal(classifyRun(payload({ workflow_run: { path: found } }), scope).kind, "failure");
  assert.equal(classifyHistoryRecord(histRun(100, SHA_A, "failure", T1, { wfpath: found }), scope).disposition, "in");
  const other = "another/path/ci.yml@refs/heads/main";
  assert.equal(classifyRun(payload({ workflow_run: { path: other } }), scope).kind, "skip");
  assert.equal(classifyHistoryRecord(histRun(100, SHA_A, "failure", T1, { wfpath: other }), scope).disposition, "out");
});

test("cross-run order compares actual offset and fractional instants; invalid dates are ambiguous", () => {
  const candidate = (updatedAt) => ({ id: 55, attempt: 1, updatedAt });
  const reference = (updatedAt) => ({ runId: 56, attempt: 1, updatedAt });
  assert.equal(compareRunOrder(candidate("2026-11-06T01:00:00+01:00"), reference("2026-11-06T00:00:00Z")), "ambiguous");
  assert.equal(compareRunOrder(candidate("2026-11-06T01:00:00+02:00"), reference("2026-11-06T00:00:00Z")), "stale");
  assert.equal(compareRunOrder(candidate("2026-11-05T23:00:00-0200"), reference("2026-11-06T00:00:00Z")), "newer");
  assert.equal(compareRunOrder(candidate("2026-11-06T00:00:00.00100Z"), reference("2026-11-06T00:00:00.001Z")), "ambiguous");
  assert.equal(compareRunOrder(candidate("2026-11-06T00:00:00.0010001Z"), reference("2026-11-06T00:00:00.001Z")), "newer");
  assert.equal(compareRunOrder(candidate("2026-02-29T00:00:00Z"), reference("2026-02-28T00:00:00Z")), "ambiguous");
  assert.equal(compareRunOrder(candidate("2026-11-06T00:00:00+24:00"), reference("2026-11-06T00:00:00Z")), "ambiguous");
});

test("a lexically later but chronologically older success cannot close a failure", async () => {
  const failure = histRun(100, SHA_A, "failure", "2026-11-06T00:00:00Z");
  const success = histRun(200, SHA_B, "success", "2026-11-06T01:00:00+02:00");
  const client = mockClient({ history: [success, failure], issues: [managedIssue(42, failureState())] });
  const result = await run({ reconcile: true, client, scope });
  assert.equal(result.effective.kind, "failure");
  assert.ok(!result.applied.some((a) => a.type === "close-recovered"));
  assert.ok(!client.calls.some((c) => c.startsWith("closeIssue:")));
});

function historyTransport(computePage) {
  const calls = [];
  const client = makeGhClient({ repo: REPO, proof: proofFor(scope), execFile(file, args) {
    assert.equal(file, "gh");
    assert.equal(args[0], "api");
    const endpoint = new URL(args[1], "https://api.github.com");
    const params = endpoint.searchParams;
    const query = {
      page: Number(params.get("page")),
      pageSize: Number(params.get("per_page")),
      branch: params.get("branch"),
    };
    calls.push(query);
    return JSON.stringify(computePage(query, calls.length));
  } });
  return { client, calls };
}

test("truncated authoritative history prevents even potential Issue recovery", async () => {
  const transport = historyTransport(() => ({ total_count: 1, workflow_runs: [] }));
  const client = mockClient({ issues: [managedIssue(42, failureState())] });
  client.getRunHistory = transport.client.getRunHistory;
  await assert.rejects(runTracker({
    client, scope, proof: proofFor(scope), dryRun: false,
    payload: payload({ workflow_run: { id: 300, conclusion: "success", head_sha: SHA_C, updated_at: T3 } }),
  }), /incomplete/);
  assert.deepEqual(client.calls, ["listOpenIssues"]);
});

test("transport rejects changed total, duplicate or invalid Run IDs, dropped and changing head pages", async () => {
  const firstPage = Array.from({ length: 50 }, (_, i) => ({ id: i + 1 }));
  const sample = [
    [({ page }) => page === 1 ? { total_count: 51, workflow_runs: firstPage } :
      { total_count: 50, workflow_runs: [] }, /incomplete/],
    [({ page }) => ({ total_count: 51, workflow_runs: page === 1 ? firstPage : [{ id: 50 }] }), /duplicate/],
    [() => ({ total_count: 1, workflow_runs: [{ id: 0 }] }), /missing/],
    [() => ({ workflow_runs: [] }), /invalid total_count/],
    [({ page }, call) => ({ total_count: 51, workflow_runs: page === 2 ? [{ id: 51 }] :
      call === 3 ? [{ id: 1, run_attempt: 2 }, ...firstPage.slice(1)] : firstPage }), /head changed/],
  ];
  for (const [response, expected] of sample) {
    const { client } = historyTransport(response);
    await assert.rejects(client.getRunHistory(scope), expected);
  }
});

test("1,000-result filtered history falls back to full workflow pagination and retains later pages", async () => {
  const total = 1001;
  const { client, calls } = historyTransport(({ page, pageSize, branch }) => {
    const start = (page - 1) * pageSize;
    const items = Math.min(pageSize, total - start);
    return { total_count: branch != null ? 1_000 : total,
      workflow_runs: Array.from({ length: items }, (_, i) => ({ id: start + i + 1 })) };
  });
  const rows = await client.getRunHistory(scope);
  assert.equal(rows.length, total);
  assert.equal(rows.at(-1).id, 1001);
  assert.equal(calls.length, 23); // filtered probe, 21 pages, one head recheck
  assert.ok(calls.every(({ pageSize }) => pageSize === 50));
  assert.equal(calls[0].branch, "main");
  assert.ok(calls.slice(1).every(({ branch }) => branch === null));
});

test("request only the pages needed for the advertised total, then recheck multi-page history", async () => {
  for (const total of [0, 1, 49, 50, 51, 99, 100, 101, 3_000]) {
    const { client, calls } = historyTransport(({ page, pageSize }) => {
      const start = (page - 1) * pageSize;
      return { total_count: total, workflow_runs: Array.from({ length: Math.min(pageSize, total - start) },
        (_, i) => ({ id: start + i + 1 })) };
    });
    assert.equal((await client.getRunHistory(scope)).length, total);
    const pages = Array.from({ length: Math.max(1, Math.ceil(total / 50)) }, (_, i) => i + 1);
    assert.deepEqual(calls.map(c => c.page), [...(total >= 1_000 ? [1] : []), ...pages, ...(pages.length > 1 ? [1] : [])]);
    assert.ok(calls.every(c => c.pageSize === 50));
  }
});

test("large history holds at the explicit bound without reading unbounded pages", async () => {
  const { client, calls } = historyTransport(() => ({ total_count: 3001, workflow_runs: [] }));
  await assert.rejects(client.getRunHistory(scope), /3000-run pagination limit/);
  assert.equal(calls.length, 2);
});

const eraProof = (verdicts) => ({
  ...proofFor(scope),
  assess(run) { return verdicts[run.id] ?? { outcome: "verified" }; },
});
const firstBad = histRun(100, SHA_A, "failure", T1);
const laterGreen = histRun(101, SHA_C, "success", T2);
const openLegacyIssue = { number: 12, body: renderMarker(scope, failureState()) };
for (const mode of ["event", "reconcile"]) {
  const invoke = (options) => runTracker({
    ...options, scope, dryRun: false, reconcile: mode === "reconcile",
    ...(mode === "event" ? { payload: payload({ workflow_run: laterGreen }) } : {}),
  });
  test(mode + ": historical lineage suppresses resolved failure but cannot close", async () => {
    for (const frontier of ["proof", "native-failure"]) {
      for (const issues of [[], [openLegacyIssue]]) {
        const client = mockClient({ issues, history: [laterGreen, firstBad] });
        const r = await invoke({ client, historyPolicy: { frontier }, proof: eraProof({
          100: { outcome: "failure", historical: true }, 101: { outcome: "legacy-cover", historical: true },
        }) });
        assert.deepEqual(r.actions.map(x => x.type), [issues.length ? "update" : "noop"]);
        assert(!client.calls.some(x => x.startsWith("closeIssue") || x.startsWith("createIssue")));
      }
    }
  });
  test(mode + ": independently verified prior-schema green may close matching current issue", async () => {
    const client = mockClient({ issues: [openLegacyIssue], history: [laterGreen, firstBad] });
    const r = await invoke({ client, historyPolicy: { frontier: "native-failure" }, proof: eraProof({
      100: { outcome: "failure", historical: true }, 101: { outcome: "verified", generation: "prior" },
    }) });
    assert.equal(r.actions.at(-1).type, "close-recovered");
    assert(client.calls.includes("closeIssue:#12"));
  });
  test(mode + ": divergent and fresh failures remain actionable", async () => {
    for (const frontier of ["proof", "native-failure"]) {
      const client = mockClient({ history: [laterGreen, firstBad], compare: "diverged" });
      const r = await invoke({ client, historyPolicy: { frontier }, proof: eraProof({
        100: { outcome: "failure", historical: true }, 101: { outcome: "legacy-cover" },
      }) });
      assert.equal(r.actions.at(-1).type, "create");
      assert(client.calls.includes("createIssue"));
    }
  });
  test(mode + ": unknown legacy coverage is held without using it to close", async () => {
    for (const frontier of ["proof", "native-failure"]) {
      const client = mockClient({ history: [laterGreen, firstBad], failOn: "compareCommits" });
      const r = await invoke({ client, historyPolicy: { frontier }, proof: eraProof({
        100: { outcome: "failure", historical: true }, 101: { outcome: "legacy-cover" },
      }) });
      assert.equal(r.actions.at(-1).type, "noop");
      assert(!client.calls.some(x => x.startsWith("closeIssue") || x.startsWith("createIssue")));
    }
  });
  test(mode + ": only retired Jobs 404 allows native frontier past an unproved success", async () => {
    const newest = histRun(102, SHA_D, "success", T3);
    const client = mockClient({ history: [newest, laterGreen, firstBad] });
    const originalRead = client.getFullCiAttempt;
    client.getFullCiAttempt = async r => {
      if (r.id === 102) throw new RetiredJobsEvidence("retired attempt");
      return originalRead(r);
    };
    const policy = { frontier: "native-failure" };
    const r = await invoke({ client, historyPolicy: policy, proof: eraProof({}) });
    assert.equal(r.actions.at(-1).type, "noop");
    assert.deepEqual(client.proofCalls, [101]);
    client.getFullCiAttempt = async () => { throw new Error("malformed response"); };
    await assert.rejects(invoke({ client, historyPolicy: policy, proof: eraProof({}) }), /malformed response/);
    assert(!client.calls.some(x => x.startsWith("closeIssue") || x.startsWith("createIssue")));
  });
}

test("malformed history policies are rejected before reads or writes", async () => {
  for (const historyPolicy of [null, [], {}, { frontier: "unbounded" }, { frontier: "proof", budget: 0 },
      { frontier: "proof", budget: 51 }, { frontier: "proof", executable: "delegate" }]) {
    const client = mockClient();
    await assert.rejects(run({ client, scope, payload: payload(), historyPolicy }), /history policy/);
    assert.deepEqual(client.calls, []);
  }
});

test("conflicting terminal raw event and history on the same attempt holds with no Issue writes", async () => {
  const client = mockClient({ history: [firstBad] });
  await assert.rejects(run({ client, scope, payload: payload({ workflow_run: { conclusion: "success" } }),
    historyPolicy: { frontier: "proof" } }), /same attempt/);
  assert(!client.calls.includes("createIssue"));
});

test("transport tags only the 404 from a Jobs endpoint, never a recheck 404", async () => {
  const endpoint = "repos/" + REPO + "/actions/runs/100";
  const runEvidence = { id: 100, attempt: 2, sha: SHA_A };
  for (const path of [endpoint, endpoint + "/attempts/2/jobs?per_page=100", endpoint + "/jobs?filter=all"]) {
    const proof = {
      profile: { workflowFile: "ci.yml" },
      async readAttempt(request) { return request("/" + path); },
      assess() { throw new Error("must not be reached"); },
    };
    const client = makeGhClient({ repo: REPO, proof, execFile(_file, args) {
      assert.deepEqual(args, ["api", path]);
      throw Object.assign(new Error("process failed"), { stderr: "gh: Not Found (HTTP 404)\n" });
    } });
    await assert.rejects(client.getFullCiAttempt(runEvidence), path === endpoint
      ? e => e.message === "process failed" && !(e instanceof RetiredJobsEvidence)
      : RetiredJobsEvidence);
  }
});

test("native failure remains actionable after the bounded scan of retired successes", async () => {
  const newest = histRun(102, SHA_D, "success", T3);
  const client = mockClient({ history: [newest, laterGreen, firstBad] });
  const originalRead = client.getFullCiAttempt;
  const requests = [];
  client.getFullCiAttempt = async r => {
    requests.push(r.id);
    if (r.id === 102) throw new RetiredJobsEvidence("retired attempt");
    return originalRead(r);
  };
  const r = await run({ client, scope, reconcile: true, historyPolicy: { frontier: "native-failure", budget: 1 },
    proof: eraProof({ 100: { outcome: "failure" } }) });
  assert.deepEqual(requests, [102, 100]);
  assert.equal(r.actions.at(-1).type, "create");
});

test("opt-in contradictory startup evidence: no writes on event or reconciliation, real failures still win", async () => {
  const proof = createProof({ workflowFile: scope.workflowFile, checkoutStep: CHECKOUT_STEP,
    requiredJobs: REQUIRED_JOBS, optionalJobs: OPTIONAL_JOBS,
    optionalNotRunConclusions: ["cancelled", "abandoned"], successfulJobStartupFailure: "hold" });
  for (const reconcile of [false, true]) for (const lane of ["compile", "platform-preview"]) {
    for (const defect of ["none", "failure", "timed_out"]) for (const tracked of [false, true]) {
      const jobs = proofJobs();
      jobs.find(j => j.name === lane).steps.push({ name: "Start runner", conclusion: "startup_failure" });
      if (defect !== "none") jobs.find(j => j.name === "system-test").steps.push({ conclusion: defect });
      const prior = histRun(100, SHA_A, "failure", T1);
      const latest = histRun(200, SHA_B, "success", T2);
      const client = mockClient({ history: [latest, prior], attemptJobs: { 200: jobs },
        issues: tracked ? [managedIssue(42, failureState()), managedIssue(43, failureState())] : [] });
      const result = await run({ scope, proof, client, reconcile, payload: reconcile ? null : payload({ workflow_run: latest }) });
      if (defect === "none") {
        assert.deepEqual(result.actions, [{ type: "noop", reason: "contradictory-startup:held" }]);
        assert.ok(!client.calls.some(c => /ensureLabel|createIssue|updateIssue|closeIssue|addComment/.test(c)));
      } else assert.ok(result.applied.some(a => a.type === (tracked ? "update" : "create")));
    }
  }
});

const PACKED_INVENTORY = {
  generation: "v3", checkoutStep: "Confirm packed revision", requiredJobs: ["compile", "system-test"],
  observedJob: "platform-preview", markers: [{job: "compile", step: "Compile actual targets"}, {job: "system-test", step: "Run system tests"}],
};
const check = (name, conclusion = "success") => ({ name, status: "completed", conclusion });
const packedProof = createProof({ workflowFile: scope.workflowFile, checkoutStep: CHECKOUT_STEP, requiredJobs: REQUIRED_JOBS,
  optionalJobs: OPTIONAL_JOBS, legacySummaryJobs: ["ci-summary"], optionalNotRunConclusions: ["cancelled", "skipped"],
  observedCheckoutInventory: PACKED_INVENTORY });
const packedAttempt = (macConclusion = "failure") => [
  ...PACKED_INVENTORY.markers.map(({job, step}) => ({ name: job, conclusion: "success",
    steps: [check(PACKED_INVENTORY.checkoutStep), check(step)] })),
  {name: "platform-preview", conclusion: macConclusion, steps: []},
];

for (const frontier of [undefined, "proof", "native-failure"]) {
  const historyPolicy = frontier && { frontier };
  test("tracker " + frontier + " ignores positively proven packed mac-only failure without masking required or legacy failure", async () => {
    const row = histRun(200, SHA_B, "failure", T2);
    const packed = packedAttempt();
    const client = mockClient({ history: [row], attemptJobs: { 200: packed } });
    const observed = await run({ scope, client, reconcile: true, proof: packedProof, historyPolicy });
    assert.equal(observed.effective.kind, "success");
    assert.equal(observed.effective.run.rawConclusion, "failure");
    assert.equal(observed.effective.run.observedLeg.conclusion, "failure");
    assert.equal(observed.actions[0].type, "noop");
    assert.ok(!client.calls.includes("createIssue"));

    const incomplete = mockClient({ history: [row], attemptJobs: { 200: packed.slice(1) } });
    const requiredRed = await run({ scope, client: incomplete, reconcile: true, proof: packedProof, historyPolicy });
    assert.equal(requiredRed.effective.kind, "failure");
    assert.equal(requiredRed.actions[0].type, "create");

    const historicalFailed = proofJobs();
    historicalFailed.at(-1).conclusion = "failure";
    const native = mockClient({ history: [row], attemptJobs: { 200: historicalFailed } });
    const legacy = await run({ scope, client: native, reconcile: true, proof: packedProof, historyPolicy });
    assert.equal(legacy.effective.kind, "failure");
    assert.equal(legacy.actions[0].type, "create");
  });

  test("tracker " + frontier + " holds packed mixed or unexplained evidence without Issue writes", async () => {
    const row = histRun(200, SHA_B, "failure", T2);
    const legacy = mockClient({ history: [row], attemptJobs: { 200: [
      ...packedAttempt(), { name: "pack", conclusion: "success", steps: [check(CHECKOUT_STEP)] },
    ] } });
    const mixed = await run({ scope, client: legacy, reconcile: true, proof: packedProof, historyPolicy });
    assert.equal(mixed.actions[0].reason, "packed-ci-proof:held");
    assert.ok(!legacy.calls.includes("createIssue"));

    const client = mockClient({ history: [row, histRun(150, SHA_A, "failure", T1)], attemptJobs: { 200: packedAttempt("skipped") } });
    const result = await run({ scope, client, reconcile: true, proof: packedProof, historyPolicy });
    assert.equal(result.actions[0].reason, "packed-ci-proof:held");
    assert.ok(!client.calls.includes("createIssue"));
  });
}

test("native-failure frontier proves an older raw red even when a newer green has divergent ancestry", async () => {
  const old = histRun(200, SHA_B, "failure", T2);
  const newest = histRun(300, SHA_C, "success", T3);
  const historyPolicy = { frontier: "native-failure" };
  const clientFor = (olderRows) => mockClient({
    history: [newest, old],
    compareMap: { [SHA_B + "..." + SHA_C]: "diverged" },
    attemptJobs: { 200: olderRows, 300: packedAttempt("skipped") },
  });

  const observed = clientFor(packedAttempt());
  const noWrite = await run({ scope, client: observed, reconcile: true, proof: packedProof, historyPolicy });
  assert.equal(noWrite.effective.kind, "success");
  assert.deepEqual(observed.proofCalls, [300, 200]);
  assert.equal(noWrite.actions[0].type, "noop");
  assert.ok(!observed.calls.includes("createIssue"));

  const requiredRed = packedAttempt();
  requiredRed[0].conclusion = "failure";
  const genuine = clientFor(requiredRed);
  const created = await run({ scope, client: genuine, reconcile: true, proof: packedProof, historyPolicy });
  assert.deepEqual(genuine.proofCalls, [300, 200]);
  assert.equal(created.actions[0].type, "create");
  assert.equal(created.actions[0].state.failure.runId, 200);
});

for (const [oldId, newId] of [["v3", "v4"], ["v5", "v6"]]) {
  const prior = {...PACKED_INVENTORY, generation: oldId};
  const current = {...prior, generation: newId, checkoutStep: "Checkout " + newId,
    markers: prior.markers.map(({job}) => ({job, step: "Verify " + newId}))};
  const proof = createProof({workflowFile: scope.workflowFile, checkoutStep: CHECKOUT_STEP,
    requiredJobs: REQUIRED_JOBS, observedCheckoutInventory: current, priorObservedCheckoutInventories: [prior]});
  for (const policy of [prior, current]) {
    test("native failure frontier uses the selected " + policy.generation + " contract for history and planning", async () => {
      const rows = packedAttempt();
      policy.markers.forEach(({step}, i) => { rows[i].steps = [check(policy.checkoutStep), check(step)]; });
      const evaluate = () => run({scope, proof, reconcile: true, historyPolicy: {frontier: "native-failure"},
        client: mockClient({history: [histRun(200, SHA_B, "failure", T2), histRun(150, SHA_A, "failure", T1)],
          attemptJobs: {200: rows, 150: packedAttempt()}})});
      const mac = await evaluate();
      assert.equal(mac.effective.kind, "success");
      assert.equal(mac.effective.run.proofGeneration, policy.generation);
      assert.equal(mac.actions[0].type, "noop");

      const historyClient = mockClient({
        history: [histRun(300, SHA_C, "success", T3), histRun(200, SHA_B, "failure", T2)],
        compareMap: { [SHA_B + "..." + SHA_C]: "diverged" },
        attemptJobs: {200: rows, 300: packedAttempt("skipped")},
      });
      const history = await run({scope, proof, reconcile: true, historyPolicy: {frontier: "native-failure"},
        client: historyClient});
      assert.deepEqual(historyClient.proofCalls, [300, 200]);
      assert.equal(history.actions[0].type, "noop");

      rows[0].steps.pop();
      assert.equal((await evaluate()).actions[0].type, "create");
      rows[0].steps.push(check(policy === prior ? current.checkoutStep : prior.checkoutStep));
      assert.equal((await evaluate()).actions[0].reason, "packed-ci-proof:held");
    });
  }
}
