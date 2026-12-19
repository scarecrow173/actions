// Source lineage: Ruviform ci/provenance/full-ci.mjs, commit 05de5bafc822771cefcf24bf6d38685c8fa4ae57.
// Repository-specific policy is supplied by the caller as data.
const SHA_RE = /^[0-9a-f]{40}$/;
const WORKFLOW_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}\.ya?ml$/;
const REPO_RE = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,99}\/[a-zA-Z0-9_.-]{1,100}$/;
const OPTIONAL_NOT_RUN = new Set(["cancelled", "abandoned", "skipped"]);
const NEGATIVE = new Set(["failure", "skipped", "cancelled", "abandoned", "timed_out", "startup_failure"]);
const STEP_FAILURE = new Set(["failure", "timed_out", "startup_failure"]);
const FIELDS = new Set(["workflowFile", "checkoutStep", "requiredJobs", "optionalJobs", "optionalNotRunConclusions", "legacySummaryJobs", "jobEvidence"]);
const PER_PAGE = 100;
const MAX_PAGES = 10;

function validText(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 250 &&
    value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
}

function textArray(value, name, { nonempty = false } = {}) {
  if (!Array.isArray(value) || (nonempty && !value.length) || value.length > 250 ||
      Array.from(value).some((item) => !validText(item)) || new Set(value).size !== value.length) {
    throw new TypeError(name + " must be a bounded array of distinct nonempty strings");
  }
  return Object.freeze([...value]);
}

export function validateProofProfile(raw) {
  if (raw == null || (Object.getPrototypeOf(raw) !== Object.prototype && Object.getPrototypeOf(raw) !== null) ||
      Reflect.ownKeys(raw).some((key) => !FIELDS.has(key))) throw new TypeError("Invalid proof profile fields");
  if (typeof raw.workflowFile !== "string" || !WORKFLOW_RE.test(raw.workflowFile)) {
    throw new TypeError("workflowFile must name one YAML file in .github/workflows");
  }
  if (!validText(raw.checkoutStep)) throw new TypeError("checkoutStep must be the exact job step name");
  const requiredJobs = textArray(raw.requiredJobs, "requiredJobs", { nonempty: true });
  const optionalJobs = textArray(raw.optionalJobs ?? [], "optionalJobs");
  const legacySummaryJobs = textArray(raw.legacySummaryJobs ?? [], "legacySummaryJobs");
  const optionalNotRunConclusions = textArray(raw.optionalNotRunConclusions ?? [], "optionalNotRunConclusions");
  if (new Set([...requiredJobs, ...optionalJobs, ...legacySummaryJobs]).size !==
      requiredJobs.length + optionalJobs.length + legacySummaryJobs.length) {
    throw new TypeError("required, optional, and legacy job names must be disjoint");
  }
  if (optionalNotRunConclusions.some((value) => !OPTIONAL_NOT_RUN.has(value)) ||
      (optionalNotRunConclusions.length && !optionalJobs.length)) {
    throw new TypeError("only an explicitly optional job can have a permitted not-run conclusion");
  }
  const rawEvidence = raw.jobEvidence ?? [];
  if (!Array.isArray(rawEvidence) || rawEvidence.length >= requiredJobs.length) {
    throw new TypeError("at least one mandatory job must retain a checkout guard");
  }
  const exceptions = new Set();
  const jobEvidence = Object.freeze(Array.from(rawEvidence, (item) => {
    const fields = item?.kind === "not-run-marker" ? ["job", "kind", "step"] : ["job", "kind"];
    if (item == null || (Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) ||
        Reflect.ownKeys(item).length !== fields.length || fields.some((field) => !Object.hasOwn(item, field)) ||
        !requiredJobs.includes(item.job) || exceptions.has(item.job) ||
        !["status-only", "not-run-marker"].includes(item.kind) ||
        (item.kind === "not-run-marker" && (!validText(item.step) || item.step === raw.checkoutStep))) {
      throw new TypeError("invalid, ambiguous, or undeclared per-job evidence policy");
    }
    exceptions.add(item.job);
    return Object.freeze(item.kind === "not-run-marker" ? { job: item.job, kind: item.kind, step: item.step } :
      { job: item.job, kind: item.kind });
  }));
  return Object.freeze({ workflowFile: raw.workflowFile, checkoutStep: raw.checkoutStep, requiredJobs,
    optionalJobs, optionalNotRunConclusions, legacySummaryJobs, jobEvidence });
}

const validId = (value) => Number.isSafeInteger(value) && value > 0;
const validRun = (run) => validId(run?.id) && validId(run.attempt) &&
  typeof run.sha === "string" && SHA_RE.test(run.sha) && validText(run.branch) && validText(run.conclusion);
const actualStepFailure = (job) => job.steps.some((step) => STEP_FAILURE.has(step?.conclusion));

function sameJob(a, b) {
  const steps = (job) => job.steps.map((s) => [s?.name, s?.status, s?.conclusion, s?.number]);
  return a != null && a.id === b.id && a.status === b.status && a.conclusion === b.conclusion &&
    JSON.stringify(steps(a)) === JSON.stringify(steps(b));
}

async function readJobs(requestPage, path) {
  const rows = [];
  const ids = new Set();
  let total;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const response = await requestPage(path + (path.includes("?") ? "&" : "?") + "per_page=" + PER_PAGE + "&page=" + page);
    if (!Array.isArray(response?.jobs) || !Number.isSafeInteger(response.total_count) ||
        response.total_count < 0 || (total !== undefined && total !== response.total_count)) {
      throw new Error("CI Jobs API response malformed or changed while paginating");
    }
    total = response.total_count;
    if (response.jobs.length !== Math.min(PER_PAGE, total - rows.length) || rows.length > total) {
      throw new Error("CI Jobs API returned an incomplete page");
    }
    for (const row of response.jobs) {
      if (!validId(row?.id) || ids.has(row.id)) throw new Error("CI Jobs API job IDs are missing or duplicated");
      ids.add(row.id);
      rows.push(row);
    }
    if (rows.length === total) return rows;
  }
  throw new Error("CI Jobs API exceeded the pagination bound");
}

function verifyScope(rows, run, exactAttempt) {
  if (!Array.isArray(rows) || !rows.length) throw new Error("CI attempt has no visible jobs");
  const keys = new Set();
  const ids = new Set();
  for (const job of rows) {
    const key = job?.run_attempt + ":" + job?.name;
    if (!validId(job?.id) || ids.has(job.id) || job.run_id !== run.id || job.head_sha !== run.sha ||
        !validId(job.run_attempt) || job.run_attempt > run.attempt ||
        (exactAttempt && job.run_attempt !== run.attempt) || !validText(job.name) ||
        job.status !== "completed" || !validText(job.conclusion) || !Array.isArray(job.steps) || keys.has(key)) {
      throw new Error("CI job evidence is ambiguous or belongs to a different run, attempt or SHA");
    }
    keys.add(key);
    ids.add(job.id);
  }
  if (!rows.some((job) => job.run_attempt === run.attempt)) throw new Error("CI evidence lacks the current attempt");
}

export function createProof(raw) {
  const profile = validateProofProfile(raw);
  const names = [...profile.requiredJobs, ...profile.optionalJobs];
  const known = new Set(names);
  const optional = new Set(profile.optionalJobs);
  const policies = new Map(profile.jobEvidence.map((item) => [item.job, item]));
  const legacySummary = new Set(profile.legacySummaryJobs);
  const isOptionalNotRun = (job) => optional.has(job.name) && profile.optionalNotRunConclusions.includes(job.conclusion);
  const expectedPath = ".github/workflows/" + profile.workflowFile;

  async function readAttempt(requestPage, repo, run) {
    if (!validRun(run) || typeof repo !== "string" || !REPO_RE.test(repo) || repo.endsWith("/.") || repo.endsWith("/..")) {
      throw new Error("CI run or repository has no usable identity");
    }
    const path = "/repos/" + repo + "/actions/runs/" + run.id;
    const exact = await readJobs(requestPage, path + "/attempts/" + run.attempt + "/jobs");
    verifyScope(exact, run, true);
    let rows = exact;
    if (run.attempt > 1 && (exact.some(isOptionalNotRun) || names.some((name) => !exact.some((j) => j.name === name)))) {
      const all = await readJobs(requestPage, path + "/jobs?filter=all");
      verifyScope(all, run, false);
      const current = new Map(all.filter((j) => j.run_attempt === run.attempt).map((j) => [j.name, j]));
      if (current.size !== exact.length || exact.some((j) => !sameJob(current.get(j.name), j))) {
        throw new Error("CI attempt and all-attempt views disagree");
      }
      rows = all;
    }
    const current = await requestPage(path);
    if (current?.id !== run.id || current.run_attempt !== run.attempt || current.status !== "completed" ||
        current.head_sha !== run.sha || current.conclusion !== run.conclusion ||
        current.head_repository?.full_name !== repo || current.head_branch !== run.branch ||
        (run.event != null && current.event !== run.event) ||
        typeof current.path !== "string" || current.path.split("@")[0] !== expectedPath) {
      throw new Error("CI run changed while its attempt was being checked");
    }
    return rows;
  }

  function assess(run, rows) {
    const notRun = [];
    const declaredNotRun = [];
    if (!validRun(run)) return { outcome: "unverified", reasons: ["invalid CI run identity"], notRun, declaredNotRun, jobs: [] };
    try {
      verifyScope(rows, run, false);
    } catch (error) {
      return { outcome: "unverified", reasons: [error.message], notRun, jobs: [] };
    }
    const latest = new Map();
    for (const job of rows) {
      if (!latest.has(job.name) || job.run_attempt > latest.get(job.name).run_attempt) latest.set(job.name, job);
    }
    const jobs = [...latest.values()];
    const verdict = (outcome, reasons = []) => ({ outcome, reasons, notRun, declaredNotRun, jobs });
    const directFailures = jobs.filter((job) => known.has(job.name) &&
      (actualStepFailure(job) || (!isOptionalNotRun(job) && NEGATIVE.has(job.conclusion))))
      .map((job) => job.name + ": " + (actualStepFailure(job) ? "step failure" : job.conclusion));
    if (directFailures.length) return verdict("failure", directFailures);
    if (jobs.some((job) => legacySummary.has(job.name))) return verdict("unverified", ["legacy CI proof cannot attest the current generation"]);
    if (!jobs.some((job) => known.has(job.name) && !policies.has(job.name) && job.steps.some((step) => step?.name === profile.checkoutStep))) {
      if (names.every((name) => latest.has(name))) return verdict("failure", ["all CI checkout guards are missing"]);
      return verdict("unverified", ["checkout proof unavailable"]);
    }
    const reasons = [];
    for (const name of names) {
      const job = latest.get(name);
      if (job == null) {
        reasons.push(name + ": expected lane missing");
        continue;
      }
      if (isOptionalNotRun(job)) {
        // A later infrastructure cancellation does not erase a failed older attempt.
        const older = rows.filter((row) => row.name === name)
          .sort((a, b) => b.run_attempt - a.run_attempt)
          .find((row) => !isOptionalNotRun(row) || actualStepFailure(row));
        if (older != null && (older.conclusion !== "success" || actualStepFailure(older))) {
          reasons.push(name + ": failure before cancellation");
        } else {
          notRun.push(name);
        }
        continue;
      }
      if (job.conclusion !== "success") {
        reasons.push(name + ": " + job.conclusion);
        continue;
      }
      const policy = policies.get(name);
      if (policy?.kind === "status-only") continue;
      const marker = policy?.step ?? profile.checkoutStep;
      const steps = job.steps.filter((step) => step?.name === marker);
      if (steps.length !== 1 || steps[0].status !== "completed" || steps[0].conclusion !== "success") {
        reasons.push(name + (policy ? ": explicit NotRun marker missing" : ": successful checkout proof missing"));
      } else if (policy) {
        declaredNotRun.push(name);
      }
    }
    for (const job of jobs) if (!known.has(job.name)) reasons.push(job.name + ": unexpected CI lane");
    if (reasons.length) return verdict("failure", reasons);
    // Preserve the distinction: optional-only raw failures are not product
    // failures, but also cannot verify the run or close a tracked failure.
    if (run.conclusion === "failure" && notRun.length) return verdict("optional-not-run");
    return verdict(run.conclusion === "success" ? "verified" : "unverified");
  }

  return Object.freeze({ profile, readAttempt, assess });
}

