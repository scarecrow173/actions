import assert from "node:assert/strict";
import test from "node:test";
import { createProof, validateProofProfile } from "../src/proof.ts";

const config = {
  workflowFile: "verify-special.yml",
  checkoutStep: "Attest actual checkout",
  requiredJobs: ["compile (linux)", "compile (windows)"],
  optionalJobs: ["compile (mac)"],
  optionalNotRunConclusions: ["cancelled", "abandoned"],
  legacySummaryJobs: ["old-aggregate"],
};
const proof = createProof(config);
const repo = "sample-owner/sample_repo";
const run = { id: 5, sha: "1".repeat(40), branch: "release/x", attempt: 1, event: "workflow_dispatch", conclusion: "success" };
function job(name, id, options = {}) {
  return {
    id, run_id: run.id, name, run_attempt: 1, head_sha: run.sha, conclusion: "success", status: "completed",
    steps: [{ name: config.checkoutStep, status: "completed", conclusion: "success", number: 1 }],
    ...options,
  };
}
const ok = () => [...config.requiredJobs, ...config.optionalJobs].map((name, i) => job(name, i + 20));
const apiRun = (target, overrides = {}) => ({
  id: target.id, run_attempt: target.attempt, status: "completed", head_sha: target.sha,
  head_repository: { full_name: repo }, head_branch: target.branch, event: target.event,
  conclusion: target.conclusion, path: ".github/workflows/verify-special.yml@refs/heads/release/x",
  ...overrides,
});
function fake(target, { exact = ok(), history = exact, metadata, total } = {}) {
  const hits = [];
  const base = "/repos/" + repo + "/actions/runs/" + target.id;
  const request = async (path) => {
    hits.push(path);
    if (path === base) return apiRun(target, metadata);
    const [href, query] = path.split("?");
    const p = new URLSearchParams(query);
    assert.equal(p.get("per_page"), "100");
    const page = Number(p.get("page"));
    const start = 100 * (page - 1);
    const isExact = href === base + "/attempts/" + target.attempt + "/jobs";
    assert.ok(isExact || (href === base + "/jobs" && p.get("filter") === "all"));
    const rows = isExact ? exact : history;
    return { jobs: rows.slice(start, start + 100), total_count: total ?? rows.length };
  };
  return { request, hits };
}

test("invalid profile references fail closed", () => {
  for (const patch of [
    { workflowFile: "../evil.yml" }, { requiredJobs: [] }, { requiredJobs: ["x", "x"] },
    { requiredJobs: ["a\nb"] }, { optionalJobs: config.requiredJobs },
    { legacySummaryJobs: config.requiredJobs }, { foo: true }, { checkoutStep: " step " },
    { optionalNotRunConclusions: ["failure"] }, { optionalJobs: [] },
  ]) assert.throws(() => validateProofProfile({ ...config, ...patch }), TypeError);
  const normalized = validateProofProfile({ workflowFile: "x.yaml", requiredJobs: ["build"], checkoutStep: "checkout" });
  assert.deepEqual(normalized.optionalNotRunConclusions, []);
  assert.ok(Object.isFrozen(normalized) && Object.isFrozen(normalized.requiredJobs));
});

test("non-default workflow/branch: prove exact checkout, then re-read metadata", async () => {
  const { request, hits } = fake(run);
  const rows = await proof.readAttempt(request, repo, run);
  assert.equal(proof.assess(run, rows).outcome, "verified");
  assert.deepEqual(hits, [
    "/repos/" + repo + "/actions/runs/5/attempts/1/jobs?per_page=100&page=1",
    "/repos/" + repo + "/actions/runs/5",
  ]);
});

test("recheck rejects changes to SHA, event, branch, path, repository, attempt or conclusion", async () => {
  for (const metadata of [
    { head_sha: "2".repeat(40) }, { path: ".github/workflows/another.yml" }, { event: "pull_request" },
    { head_branch: "else" }, { head_repository: { full_name: "another/else" } }, { run_attempt: 2 },
    { conclusion: "failure" }, { status: "in_progress" },
  ]) await assert.rejects(proof.readAttempt(fake(run, { metadata }).request, repo, run), /changed/);
});

test("malformed or disjoint job identities never attest an attempt", async () => {
  for (const update of [
    { run_id: 6 }, { head_sha: "2".repeat(40) }, { run_attempt: 2 },
    { name: config.requiredJobs[1] }, { id: 21 }, { steps: null }, { status: "in_progress" },
  ]) {
    const rows = ok(); Object.assign(rows[0], update);
    await assert.rejects(proof.readAttempt(fake(run, { exact: rows }).request, repo, run), /job|duplicated/);
    assert.equal(proof.assess(run, rows).outcome, "unverified");
  }
});

test("incomplete page and empty attempt never prove", async () => {
  await assert.rejects(proof.readAttempt(fake(run, { total: 100 }).request, repo, run), /incomplete page/);
  await assert.rejects(proof.readAttempt(fake(run, { exact: [] }).request, repo, run), /no visible jobs/);
});

test("stable pagination above 100 rows rechecks independently", async () => {
  const rows = Array.from({ length: 101 }, (_, i) => job("job-" + i, 100 + i));
  const { request, hits } = fake(run, { exact: rows });
  assert.equal((await proof.readAttempt(request, repo, run)).length, 101);
  assert.match(hits[1], /per_page=100&page=2$/);
  const highLaneCount = createProof({ ...config, requiredJobs: rows.map((row) => row.name), optionalJobs: [], optionalNotRunConclusions: [] });
  assert.equal(highLaneCount.assess(run, rows).outcome, "verified");
});

test("a missing, duplicate, or failed checkout guard cannot pass", () => {
  for (const steps of [[], [ok()[0].steps[0], ok()[0].steps[0]],
      [{ ...ok()[0].steps[0], conclusion: "failure" }]]) {
    const rows = ok(); rows[0].steps = steps;
    assert.equal(proof.assess(run, rows).outcome, "failure");
  }
});

test("an unexpected or missing lane, even optional, cannot pass", () => {
  for (const rows of [[...ok(), job("unexpected", 100)], ok().slice(1), ok().slice(0, 2)]) {
    assert.equal(proof.assess(run, rows).outcome, "failure");
  }
});

test("optional cancellation or abandonment is not a product failure and never verifies raw failure", () => {
  for (const conclusion of config.optionalNotRunConclusions) {
    const rows = ok(); Object.assign(rows[2], { conclusion, steps: [] });
    const result = proof.assess({ ...run, conclusion: "failure" }, rows);
    assert.equal(result.outcome, "optional-not-run");
    assert.deepEqual(result.notRun, [config.optionalJobs[0]]);
  }
  const rows = ok(); Object.assign(rows[2], { conclusion: "cancelled", steps: [] });
  const strict = createProof({ ...config, optionalNotRunConclusions: [] });
  assert.equal(strict.assess({ ...run, conclusion: "failure" }, rows).outcome, "failure");
});

test("optional lane cancellation cannot conceal an actual failed step", () => {
  const rows = ok();
  rows[2].conclusion = "cancelled"; rows[2].steps[0].conclusion = "failure";
  assert.equal(proof.assess({ ...run, conclusion: "failure" }, rows).outcome, "failure");
});

test("only selected interrupted jobs can ignore a startup diagnostic; required and actual failures remain", () => {
  const failed = { ...run, conclusion: "failure" };
  for (const interrupt of ["cancelled", "abandoned"]) {
    const rows = ok();
    Object.assign(rows[2], { conclusion: interrupt, steps: [{ name: "Start runner", conclusion: "startup_failure" }] });
    const result = proof.assess(failed, rows);
    assert.equal(result.outcome, "optional-not-run");
    assert.deepEqual(result.notRun, [config.optionalJobs[0]]);
    // A green workflow may still certify independently verified required work, never the interrupted job.
    assert.equal(proof.assess(run, rows).outcome, "verified");
    assert.deepEqual(proof.assess(run, rows).notRun, [config.optionalJobs[0]]);
    for (const conclusion of ["failure", "timed_out"]) {
      const withFailure = [...rows.slice(0, 2), { ...rows[2], steps: [...rows[2].steps, { conclusion }] }];
      assert.equal(proof.assess(failed, withFailure).outcome, "failure");
    }
    const strict = createProof({ ...config, requiredJobs: [...config.requiredJobs, ...config.optionalJobs],
      optionalJobs: [], optionalNotRunConclusions: [] });
    assert.equal(strict.assess(failed, rows).outcome, "failure");
    // An optional job's startup_failure conclusion is not itself configured as NotRun.
    assert.equal(proof.assess(failed, [...rows.slice(0, 2), { ...rows[2], conclusion: "startup_failure" }]).outcome, "failure");
    const requiredStart = rows.map((j, i) => i === 0 ? { ...j, steps: [...j.steps, { conclusion: "startup_failure" }] } : j);
    assert.equal(proof.assess(run, requiredStart).outcome, "failure");
  }
});

test("an earlier real failure cannot be hidden by a later interrupted startup", async () => {
  const target = { ...run, attempt: 2, conclusion: "failure" };
  const exact = [job(config.optionalJobs[0], 100, {
    run_attempt: 2, conclusion: "cancelled", steps: [{ conclusion: "startup_failure" }],
  })];
  for (const previousStep of ["startup_failure", "failure", "timed_out"]) {
    const prior = ok();
    Object.assign(prior[2], { conclusion: "abandoned", steps: [{ conclusion: previousStep }] });
    const rows = await proof.readAttempt(fake(target, { exact, history: [...prior, ...exact] }).request, repo, target);
    assert.equal(proof.assess(target, rows).outcome, previousStep === "startup_failure" ? "optional-not-run" : "failure");
  }
});

test("legacy-only evidence is inconclusive; a retired lane in current evidence is a schema failure", () => {
  const legacy = job("old-aggregate", 77, { steps: [] });
  const rows = ok().map(j => ({ ...j, steps: [] }));
  assert.equal(proof.assess(run, [...rows, legacy]).outcome, "unverified");
  assert.equal(proof.assess(run, [...ok(), legacy]).outcome, "failure");
  // A marker on an undeclared job cannot turn malformed current evidence into ignored legacy data.
  assert.equal(proof.assess(run, [...rows, legacy, job("unexpected", 81)]).outcome, "failure");
});

test("absence of current marker on legacy run is unverified, a known failed lane is failure", () => {
  const rows = [...ok().map((j) => ({ ...j, steps: [] })), job("old-aggregate", 77, { conclusion: "failure", steps: [] })];
  const target = { ...run, conclusion: "failure" };
  assert.equal(proof.assess(target, rows).outcome, "unverified");
  rows[1].conclusion = "failure";
  assert.equal(proof.assess(target, rows).outcome, "failure");
});

test("all known lanes lacking checkout guards are never accepted", () => {
  const rows = ok().map((j) => ({ ...j, steps: [] }));
  assert.equal(proof.assess(run, rows).outcome, "failure");
});

test("partial rerun combines prior rows only after exact/all attempt equality", async () => {
  const target = { ...run, attempt: 2 };
  const exact = [job(config.requiredJobs[0], 100, { run_attempt: 2 })];
  const history = [...ok(), ...exact];
  const rows = await proof.readAttempt(fake(target, { exact, history }).request, repo, target);
  assert.equal(proof.assess(target, rows).outcome, "verified");
  const changed = [...ok(), { ...exact[0], id: 101 }];
  await assert.rejects(proof.readAttempt(fake(target, { exact, history: changed }).request, repo, target), /disagree/);
  assert.equal(proof.assess(target, ok()).outcome, "unverified");
});

test("partial rerun cannot erase prior optional actual failure with cancellation", async () => {
  const target = { ...run, attempt: 2, conclusion: "failure" };
  const exact = [job(config.optionalJobs[0], 100, { run_attempt: 2, conclusion: "cancelled", steps: [] })];
  const prior = ok();
  prior[2].conclusion = "failure";
  const rows = await proof.readAttempt(fake(target, { exact, history: [...prior, ...exact] }).request, repo, target);
  assert.equal(proof.assess(target, rows).outcome, "failure");
});

test("data-only special job evidence preserves a declared NotRun separately from infrastructure", () => {
  const jobEvidence = [
    { job: "dependency", kind: "status-only" },
    { job: "real gui", kind: "not-run-marker", step: "Record real GUI as NotRun" },
  ];
  const checked = createProof({ ...config, requiredJobs: [...config.requiredJobs, "dependency", "real gui"], jobEvidence });
  const state = [...ok(), job("dependency", 32, { steps: [] }), job("real gui", 33, { steps: [
    { name: "Record real GUI as NotRun", status: "completed", conclusion: "success", number: 1 },
  ] })];
  const report = checked.assess(run, state);
  assert.equal(report.outcome, "verified");
  assert.deepEqual(report.declaredNotRun, ["real gui"]);
  assert.deepEqual(report.notRun, []);
  for (const steps of [[], [...state[4].steps, ...state[4].steps],
      [{ ...state[4].steps[0], conclusion: "skipped" }]]) {
    assert.equal(checked.assess(run, [...state.slice(0, 4), { ...state[4], steps }]).outcome, "failure");
  }
  const wrongSha = state.map((row) => row.name === "dependency" ? { ...row, head_sha: "2".repeat(40) } : row);
  assert.equal(checked.assess(run, wrongSha).outcome, "unverified");
});
test("cannot smuggle job exceptions or exempt every mandatory checkout guard", () => {
  const raw = { ...config, requiredJobs: ["a", "b", "c"] };
  for (const jobEvidence of [
    [{ job: "foreign", kind: "status-only" }], [{ job: config.optionalJobs[0], kind: "status-only" }],
    [{ job: "a", kind: "shell", step: "unexpected" }],
    [{ job: "a", kind: "status-only", step: "unexpected" }],
    [{ job: "a", kind: "not-run-marker", step: config.checkoutStep }],
    [{ job: "a", kind: "status-only" }, { job: "a", kind: "status-only" }],
    ["a", "b", "c"].map((job) => ({ job, kind: "status-only" })),
  ]) assert.throws(() => createProof({ ...raw, jobEvidence }), TypeError);
});

test("successful job plus a startup_failure is contradictory only under explicit non-generation policy", () => {
  const strict = createProof({ ...config, successfulJobStartupFailure: "hold" });
  for (const bad of [null, false, 1, "ignore", {}, []])
    assert.throws(() => createProof({ ...config, successfulJobStartupFailure: bad }));
  for (const lane of [0, 2]) for (const conclusion of ["success", "failure"]) {
    const rows = ok();
    rows[lane].steps.push({ name: "startup", conclusion: "startup_failure" });
    const target = { ...run, conclusion };
    assert.equal(proof.assess(target, rows).outcome, "failure");
    assert.equal(strict.assess(target, rows).outcome, "contradictory-startup");
    for (const actual of ["failure", "timed_out"]) {
      const extra = { ...rows[lane], steps: [...rows[lane].steps, { conclusion: actual }] };
      assert.equal(strict.assess(target, rows.map((j,i) => i === lane ? extra : j)).outcome, "failure");
    }
    rows[lane].conclusion = "startup_failure";
    assert.equal(strict.assess(target, rows).outcome, "failure");
  }
  const rerun = { ...run, attempt: 2 };
  for (const interrupt of ["cancelled", "abandoned"]) {
    const history = ok();
    const latest = { ...history[2], id: 42, run_attempt: 2, conclusion: interrupt, steps: [{ conclusion: "startup_failure" }] };
    assert.equal(strict.assess(rerun, [...history, latest]).outcome, "verified");
    history[2].steps.push({ conclusion: "startup_failure" });
    assert.equal(strict.assess(rerun, [...history, latest]).outcome, "contradictory-startup");
    history[2].steps.push({ conclusion: "failure" });
    assert.equal(strict.assess(rerun, [...history, latest]).outcome, "failure");
    const repaired = { ...ok()[2], id: 42, run_attempt: 2 };
    assert.equal(strict.assess(rerun, [...history, repaired]).outcome, "verified");
  }
});

const retiredConfig = {
  workflowFile: "verify-special.yml", checkoutStep: "Verify actual checkout SHA (v2)",
  requiredJobs: [
    ...["verify", "observability-verify", "ui-gpui-verify", "l1-real-verify"].flatMap(n =>
      ["ubuntu-latest", "windows-latest"].map(os => n + " (" + os + ")")),
    "rt-verify", "icc-verify", "compression-verify", "io-structured-verify", "ui-gpui-offscreen-verify", "bench", "msrv-verify",
  ],
  optionalJobs: ["verify-macos", "observability-verify-macos", "ui-gpui-verify-macos", "l1-real-verify-macos"],
  optionalNotRunConclusions: ["cancelled", "abandoned"], successfulJobStartupFailure: "hold", legacySummaryJobs: ["ci-summary"],
  priorCheckoutInventory: { checkoutStep: "Verify actual checkout SHA (v1)",
    additionalRequiredJobs: ["ui-verify (ubuntu-latest)", "ui-verify (windows-latest)"], additionalOptionalJobs: ["ui-verify-macos"] },
};
const retiredProof = createProof(retiredConfig);
const retired = retiredConfig.priorCheckoutInventory;
function inventoryRows(prior, attempt = 1) {
  const names = [...retiredConfig.requiredJobs, ...retiredConfig.optionalJobs,
    ...(prior ? [...retired.additionalRequiredJobs, ...retired.additionalOptionalJobs] : [])];
  return names.map((name, i) => job(name, attempt * 100 + i, { run_attempt: attempt, steps: [{
    name: prior ? retired.checkoutStep : retiredConfig.checkoutStep, status: "completed", conclusion: "success",
  }] }));
}
test("prior inventory is exact, additive and disjoint", () => {
  for (const invalid of [null, {}, { ...retired, extra: true }, { ...retired, checkoutStep: retiredConfig.checkoutStep },
    { ...retired, additionalRequiredJobs: [], additionalOptionalJobs: [] },
    { ...retired, additionalRequiredJobs: retiredConfig.optionalJobs }, { ...retired, additionalOptionalJobs: retired.additionalRequiredJobs },
    { ...retired, additionalOptionalJobs: ["ci-summary"] }, { ...retired, additionalOptionalJobs: ["w", "w"] }]) {
    assert.throws(() => createProof({ ...retiredConfig, priorCheckoutInventory: invalid }), TypeError);
  }
  assert.throws(() => createProof({ ...retiredConfig, generations: {} }), TypeError);
});
for (const prior of [true, false]) {
  const label = prior ? "historic 22" : "current 19";
  test(label + " all lanes and exact successful checkout are required", () => {
    const rows = inventoryRows(prior);
    assert.equal(rows.length, prior ? 22 : 19);
    const assess = a => retiredProof.assess(run, a).outcome;
    assert.equal(assess(rows), "verified");
    for (const lane of rows) {
      assert.equal(assess(rows.filter(j => j !== lane)), "failure");
      assert.equal(assess(rows.map(j => j === lane ? { ...j, steps: [] } : j)), "failure");
    }
    assert.equal(assess([...rows, job("unregistered", 200)]), "failure");
    const mixed = structuredClone(rows); mixed[0].steps[0].name = prior ? retiredConfig.checkoutStep : retired.checkoutStep;
    assert.equal(assess(mixed), "failure");
    assert.equal(assess([job("ci-summary", 999, { steps: [] })]), "unverified");
  });
  test(label + " optional Mac interruptions, real errors, contradictions and retry evidence stay distinct", async () => {
    const mac = prior ? "ui-verify-macos" : "ui-gpui-verify-macos";
    for (const interrupted of ["cancelled", "abandoned"]) {
      const rows = inventoryRows(prior);
      const lane = rows.find(j => j.name === mac);
      lane.conclusion = interrupted;
      lane.steps = [{ name: "Set up job", conclusion: "startup_failure", status: "completed" }];
      const failure = { ...run, conclusion: "failure" };
      const notRun = retiredProof.assess(failure, rows);
      assert.equal(notRun.outcome, "optional-not-run"); assert.deepEqual(notRun.notRun, [mac]);
      for (const bad of ["failure", "timed_out"]) {
        assert.equal(retiredProof.assess(failure, rows.map(j => j === lane ? {...j, conclusion: bad} : j)).outcome, "failure");
        assert.equal(retiredProof.assess(failure, rows.map(j => j === lane ? {...j, steps: [{conclusion: bad}]} : j)).outcome, "failure");
      }
      const retry = { ...run, attempt: 2, conclusion: "failure" };
      const exact = [{ ...lane, id: 999, run_attempt: 2 }];
      const history = inventoryRows(prior); history.find(j => j.name === mac).conclusion = "failure";
      const admitted = await retiredProof.readAttempt(fake(retry, {exact, history: [...history, ...exact]}).request, repo, retry);
      assert.equal(retiredProof.assess(retry, admitted).outcome, "failure");
    }
    const conflict = inventoryRows(prior); conflict[0].steps.push({ name: "start", conclusion: "startup_failure" });
    assert.equal(retiredProof.assess(run, conflict).outcome, "contradictory-startup");
  });
  test(label + " same-era partial rerun can recover; mixed generations including fully superseded attempts cannot", async () => {
    const retry = { ...run, attempt: 2 };
    for (const exact of [inventoryRows(prior, 2).slice(0, 1), inventoryRows(prior, 2)]) {
      for (const same of [true, false]) {
        const history = [...inventoryRows(same ? prior : !prior), ...exact];
        const {request,hits} = fake(retry, {exact,history});
        const rows = await retiredProof.readAttempt(request, repo, retry);
        assert.ok(hits.some(p => p.includes("filter=all")));
        assert.equal(retiredProof.assess(retry, rows).outcome, same ? "verified" : "failure");
      }
      await assert.rejects(retiredProof.readAttempt(fake(retry, {exact}).request, repo, retry), /prior attempt/);
      await assert.rejects(retiredProof.readAttempt(fake(retry, {exact,history:[...inventoryRows(prior),{...exact[0],id:999}]}).request, repo, retry), /disagree/);
    }
  });
}

const PACKED = {
  generation: "v3",
  checkoutStep: "Attest packed checkout",
  requiredJobs: config.requiredJobs,
  observedJob: config.optionalJobs[0],
  markers: config.requiredJobs.map(job => ({ job, step: "Execute retained verification" })),
};
const packedProfile = () => createProof({ ...config, observedCheckoutInventory: PACKED });
const step = (name, conclusion = "success") => ({ name, status: "completed", conclusion });
const packedRows = (attempt = 1) => [...PACKED.requiredJobs, PACKED.observedJob].map((name, index) =>
  job(name, attempt * 100 + index, {
    run_attempt: attempt, steps: [step(PACKED.checkoutStep), step("Execute retained verification")],
  }));

test("observed inventory opt-in requires exact, independent and bounded roles and steps", () => {
  for (const change of [
    { generation: "mixed" }, { checkoutStep: config.checkoutStep },
    { observedJob: PACKED.requiredJobs[0] }, { observedJob: "old-aggregate" },
    { markers: [] }, { markers: [PACKED.markers[0], PACKED.markers[0]] },
    { markers: [PACKED.markers[0], { job: PACKED.observedJob, step: "wrong" }] },
  ]) assert.throws(() => validateProofProfile({ ...config, observedCheckoutInventory: { ...PACKED, ...change } }), TypeError);
  assert.ok(Object.isFrozen(packedProfile().profile.observedCheckoutInventory.markers));
});

test("only concrete, current Mac failure explains a red aggregate after exact packed proof", () => {
  const p = packedProfile();
  const red = { ...run, conclusion: "failure" };
  const rows = packedRows();
  const observer = rows.at(-1);
  for (const conclusion of ["failure", "timed_out", "cancelled", "abandoned", "skipped"]) {
    Object.assign(observer, { conclusion, steps: [] });
    const yes = p.assess(run, rows);
    assert.equal(yes.outcome, "verified");
    assert.equal(yes.observedLeg.conclusion, conclusion);
    assert.equal(p.assess(red, rows).outcome, ["failure", "timed_out"].includes(conclusion) ? "verified" : "unverified");
  }
  assert.equal(p.assess(run, rows.slice(0, -1)).observedLeg.conclusion, "missing");
  assert.equal(p.assess(red, rows.slice(0, -1)).outcome, "unverified");
  const current = { ...red, attempt: 2 };
  Object.assign(observer, { conclusion: "failure", steps: [] });
  assert.equal(p.assess(current, [...rows, ...packedRows(2).slice(0, -1)]).outcome, "unverified");
  Object.assign(observer, { conclusion: "success", steps: [step(PACKED.checkoutStep), step("Underlying failure", "failure")] });
  assert.equal(p.assess(red, rows).observedLeg.conclusion, "failure");
  assert.equal(p.assess(red, rows).outcome, "unverified");
});

test("packed required scope and step evidence are fail-closed", () => {
  const p = packedProfile();
  const rows = packedRows();
  assert.equal(p.assess(run, rows).outcome, "verified");
  assert.equal(p.assess(run, rows.slice(1)).outcome, "failure");
  assert.equal(p.assess(run, [...rows, job("unexpected", 500, { steps: [] })]).outcome, "failure");
  for (const steps of [[], [step(PACKED.checkoutStep)], [step(PACKED.checkoutStep), step("Execute retained verification", "skipped")],
      [step(PACKED.checkoutStep), step("Execute retained verification"), step("Execute retained verification")]]) {
    assert.equal(p.assess(run, [{ ...rows[0], steps }, ...rows.slice(1)]).outcome, "failure");
  }
});

test("new history opt-in retains historical Mac semantics and detects mixed attempts", async () => {
  const p = packedProfile();
  const past = ok();
  assert.deepEqual(p.assess(run, past), proof.assess(run, past));
  past.at(-1).conclusion = "failure";
  assert.deepEqual(p.assess({ ...run, conclusion: "failure" }, past), proof.assess({ ...run, conclusion: "failure" }, past));
  const target = { ...run, attempt: 2 };
  const exact = packedRows(2);
  const mixed = fake(target, { exact, history: [...past, ...exact] });
  const read = await p.readAttempt(mixed.request, repo, target);
  assert.equal(p.assess(target, read).outcome, "unverified");
  assert.match(p.assess(target, read).reasons.join(), /mixed/);
  await assert.rejects(p.readAttempt(fake(target, { exact, history: exact }).request, repo, target), /prior attempt/);
});

const modern = { ...PACKED, generation: "v4", checkoutStep: "Checkout v4",
  markers: PACKED.requiredJobs.map(job => ({job, step: "Verify v4"})) };
const multi = { ...config, observedCheckoutInventory: modern, priorObservedCheckoutInventories: [PACKED] };

test("observed history rejects ambiguous selectors and malformed entries", () => {
  for (const prior of [null, [], [null], [PACKED, PACKED], [{...PACKED, generation: "v4"}],
      [{...PACKED, checkoutStep: modern.checkoutStep}], [{...PACKED, checkoutStep: "Verify v4"}],
      [{...PACKED, markers: []}]]) {
    assert.throws(() => createProof({...multi, priorObservedCheckoutInventories: prior}), TypeError);
  }
  assert.throws(() => createProof({...config, priorObservedCheckoutInventories: [PACKED]}), TypeError);
});

test("checkout selects exactly one observed contract across complete and partial reruns", async () => {
  const p = createProof(multi);
  const target = {...run, attempt: 2};
  const modernRows = attempt => packedRows(attempt).map(row => ({...row,
    steps: [step(modern.checkoutStep), step("Verify v4")]}));
  for (const [rows, other, generation] of [[packedRows, modernRows, "v3"], [modernRows, packedRows, "v4"]]) {
    const exact = rows(2).slice(0, 1);
    const read = await p.readAttempt(fake(target, {exact, history: [...rows(1), ...exact]}).request, repo, target);
    assert.equal(p.assess(target, read).outcome, "verified");
    assert.equal(p.assess(target, read).generation, generation);
    const wrong = rows(1);
    wrong[0].steps[1] = other(1)[0].steps[1];
    assert.equal(p.assess(run, wrong).outcome, "failure");
    const complete = rows(2);
    const mixed = fake(target, {exact: complete, history: [...other(1), ...complete]});
    assert.equal(p.assess(target, await p.readAttempt(mixed.request, repo, target)).outcome, "unverified");
    assert.notEqual(p.assess(run, rows(1).map(row => ({...row, steps: row.steps.slice(1)}))).outcome, "verified");
  }
});
