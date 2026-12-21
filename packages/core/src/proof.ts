import { assessObservedInventory, validateObservedInventory, type ObservedLeg } from "./proof-observed-inventory.ts";
export type { ObservedLeg } from "./proof-observed-inventory.ts";
import { selectGeneration } from "./proof-generations.ts";
import { assessGenerationRows, validateGenerationProof } from "./proof-generation-verdict.ts";
// Source lineage: Ruviform ci/provenance/full-ci.mjs, commit 05de5bafc822771cefcf24bf6d38685c8fa4ae57.
// Repository-specific policy is supplied by the caller as data.
export type ProofRun = {
  id: number;
  attempt: number;
  sha: string;
  branch: string;
  conclusion: string;
  event?: string | null;
};

type ProofStep = { name?: string; status?: string; conclusion?: string | null; number?: number } | null;
export type ProofJob = {
  id: number;
  run_id: number;
  run_attempt: number;
  head_sha: string;
  name: string;
  status: string;
  conclusion: string;
  steps: ProofStep[];
};

export type ProofOutcome = "verified" | "failure" | "optional-not-run" | "contradictory-startup" | "unverified";
type Evidence = Readonly<{ job: string; kind: "status-only" }> |
  Readonly<{ job: string; kind: "not-run-marker"; step: string }>;
type RequestPage = (path: string) => unknown;

export type VerificationProfile = ReturnType<typeof validateProofProfile>;
export type Proof = ReturnType<typeof createProof>;

const SHA_RE = /^[0-9a-f]{40}$/;
const WORKFLOW_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}\.ya?ml$/;
const REPO_RE = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,99}\/[a-zA-Z0-9_.-]{1,100}$/;
const OPTIONAL_NOT_RUN = new Set(["cancelled", "abandoned", "skipped"]);
const NEGATIVE = new Set(["failure", "skipped", "cancelled", "abandoned", "timed_out", "startup_failure"]);
const STEP_FAILURE = new Set(["failure", "timed_out", "startup_failure"]);
const FIELDS = new Set<PropertyKey>(["workflowFile", "checkoutStep", "requiredJobs", "optionalJobs", "optionalNotRunConclusions", "legacySummaryJobs", "jobEvidence", "generations", "successfulJobStartupFailure", "priorCheckoutInventory", "observedCheckoutInventory", "priorObservedCheckoutInventories"]);
const PER_PAGE = 100;
const MAX_PAGES = 10;

function validText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 250 &&
    value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
}

function textArray(value: unknown, name: string, { nonempty = false } = {}) {
  if (!Array.isArray(value) || (nonempty && !value.length) || value.length > 250 ||
      Array.from(value).some((item) => !validText(item)) || new Set(value).size !== value.length) {
    throw new TypeError(name + " must be a bounded array of distinct nonempty strings");
  }
  return Object.freeze([...value] as string[]);
}

export function validateProofProfile(raw: unknown) {
  if (raw == null || (Object.getPrototypeOf(raw) !== Object.prototype && Object.getPrototypeOf(raw) !== null) ||
      Reflect.ownKeys(raw).some((key) => !FIELDS.has(key))) throw new TypeError("Invalid proof profile fields");
  const input = raw as Record<string, unknown>;
  if (typeof input.workflowFile !== "string" || !WORKFLOW_RE.test(input.workflowFile)) {
    throw new TypeError("workflowFile must name one YAML file in .github/workflows");
  }
  if (!validText(input.checkoutStep)) throw new TypeError("checkoutStep must be the exact job step name");
  const requiredJobs = textArray(input.requiredJobs, "requiredJobs", { nonempty: true });
  const optionalJobs = textArray(input.optionalJobs ?? [], "optionalJobs");
  const legacySummaryJobs = textArray(input.legacySummaryJobs ?? [], "legacySummaryJobs");
  const optionalNotRunConclusions = textArray(input.optionalNotRunConclusions ?? [], "optionalNotRunConclusions");
  if (new Set([...requiredJobs, ...optionalJobs, ...legacySummaryJobs]).size !==
      requiredJobs.length + optionalJobs.length + legacySummaryJobs.length) {
    throw new TypeError("required, optional, and legacy job names must be disjoint");
  }
  if (optionalNotRunConclusions.some((value) => !OPTIONAL_NOT_RUN.has(value)) ||
      (optionalNotRunConclusions.length && !optionalJobs.length)) {
    throw new TypeError("only an explicitly optional job can have a permitted not-run conclusion");
  }
  const rawEvidence = input.jobEvidence ?? [];
  if (!Array.isArray(rawEvidence) || rawEvidence.length >= requiredJobs.length) {
    throw new TypeError("at least one mandatory job must retain a checkout guard");
  }
  const exceptions = new Set<string>();
  const jobEvidence = Object.freeze(Array.from<unknown, Evidence>(rawEvidence, (candidate) => {
    const item = candidate as Record<string, unknown> | null | undefined;
    const fields = item?.kind === "not-run-marker" ? ["job", "kind", "step"] : ["job", "kind"];
    if (item == null || (Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) ||
        Reflect.ownKeys(item).length !== fields.length || fields.some((field) => !Object.hasOwn(item, field)) ||
        (typeof item.job !== "string" || !requiredJobs.includes(item.job)) || exceptions.has(item.job) ||
        (item.kind !== "status-only" && item.kind !== "not-run-marker") ||
        (item.kind === "not-run-marker" && (!validText(item.step) || item.step === input.checkoutStep))) {
      throw new TypeError("invalid, ambiguous, or undeclared per-job evidence policy");
    }
    exceptions.add(item.job);
    return Object.freeze(item.kind === "not-run-marker" ? { job: item.job, kind: item.kind, step: item.step as string } :
      { job: item.job, kind: item.kind });
  }));
  if (input.generations !== undefined && (optionalJobs.length || legacySummaryJobs.length)) {
    throw new TypeError("generation policy cannot be combined with legacy summary or optional job modes");
  }
  if (Object.hasOwn(input, "successfulJobStartupFailure") &&
      (input.successfulJobStartupFailure !== "hold" || input.generations !== undefined))
    throw new TypeError("successfulJobStartupFailure must be hold and cannot override generation policy");
  const prior = input.priorCheckoutInventory;
  const priorCheckoutInventory = prior === undefined ? undefined : (() => {
    if (input.generations !== undefined || prior === null || typeof prior !== "object" ||
        (Object.getPrototypeOf(prior) !== Object.prototype && Object.getPrototypeOf(prior) !== null) ||
        Reflect.ownKeys(prior).some(k => !["checkoutStep", "additionalRequiredJobs", "additionalOptionalJobs"].includes(String(k)))) {
      throw new TypeError("invalid prior checkout inventory");
    }
    const p = prior as Record<string, unknown>;
    if (!validText(p.checkoutStep) || p.checkoutStep === input.checkoutStep ||
        jobEvidence.some(e => e.kind === "not-run-marker" && e.step === p.checkoutStep)) {
      throw new TypeError("prior checkout must have a distinct proof step");
    }
    const required = textArray(p.additionalRequiredJobs ?? [], "additionalRequiredJobs");
    const optional = textArray(p.additionalOptionalJobs ?? [], "additionalOptionalJobs");
    const all = [...requiredJobs, ...optionalJobs, ...legacySummaryJobs, ...required, ...optional];
    if (!(required.length + optional.length) || new Set(all).size !== all.length ||
        required.length + requiredJobs.length > 250 || optional.length + optionalJobs.length > 250) {
      throw new TypeError("prior inventory must add bounded, disjoint job names");
    }
    return Object.freeze({ checkoutStep: p.checkoutStep, additionalRequiredJobs: required, additionalOptionalJobs: optional });
  })();
  const holdStartup = input.successfulJobStartupFailure === "hold";
  const generations = input.generations === undefined ? undefined :
    validateGenerationProof(input.generations, requiredJobs, input.checkoutStep, jobEvidence);
  const signals = generations?.generations.signals ?? [];
  const legacy = Object.freeze({
    steps: Object.freeze([input.checkoutStep, ...(priorCheckoutInventory ? [priorCheckoutInventory.checkoutStep] : []),
      ...signals.filter(s => s.kind === "step").map(s => s.name)]),
    jobs: Object.freeze([...legacySummaryJobs, ...signals.filter(s => s.kind === "job").map(s => s.name)]),
    generations: Object.freeze(generations?.generations.eras.map(era => era.id) ?? []),
  });
  const observedCheckoutInventory = input.observedCheckoutInventory === undefined ? undefined :
    validateObservedInventory(input.observedCheckoutInventory, legacy);
  const priorObservedCheckoutInventories = (() => {
    const raw = input.priorObservedCheckoutInventories;
    if (raw === undefined) return;
    if (!observedCheckoutInventory || !Array.isArray(raw) || !raw.length || raw.length > 250) {
      throw new TypeError("prior observed inventories require a current inventory and 1-250 prior entries");
    }
    const history = Array.from(raw, item => validateObservedInventory(item, legacy));
    const policies = [observedCheckoutInventory, ...history];
    const checkouts = new Set(policies.map(p => p.checkoutStep));
    if (checkouts.size !== policies.length || new Set(policies.map(p => p.generation)).size !== policies.length ||
        policies.some(p => p.markers.some(m => checkouts.has(m.step)))) {
      throw new TypeError("observed generations and checkout markers must be distinct");
    }
    return Object.freeze(history);
  })();
  return Object.freeze({ holdStartup, generations, priorCheckoutInventory, workflowFile: input.workflowFile, checkoutStep: input.checkoutStep, requiredJobs,
    optionalJobs, optionalNotRunConclusions, legacySummaryJobs, jobEvidence,
    ...(priorObservedCheckoutInventories === undefined ? {} : {priorObservedCheckoutInventories}),
    ...(observedCheckoutInventory === undefined ? {} : {observedCheckoutInventory}) });
}

const validId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const validRun = (run: ProofRun) => validId(run?.id) && validId(run.attempt) &&
  typeof run.sha === "string" && SHA_RE.test(run.sha) && validText(run.branch) && validText(run.conclusion);

function sameJob(a: ProofJob | undefined, b: ProofJob) {
  const steps = (job: ProofJob) => job.steps.map((s) => [s?.name, s?.status, s?.conclusion, s?.number]);
  return a != null && a.id === b.id && a.status === b.status && a.conclusion === b.conclusion &&
    JSON.stringify(steps(a)) === JSON.stringify(steps(b));
}

async function readJobs(requestPage: RequestPage, path: string) {
  const rows: ProofJob[] = [];
  const ids = new Set<number>();
  let total: number | undefined;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const response = await requestPage(path + (path.includes("?") ? "&" : "?") + "per_page=" + PER_PAGE + "&page=" + page) as { jobs?: unknown; total_count?: number } | null;
    if (!Array.isArray(response?.jobs) || (typeof response.total_count !== "number" || !Number.isSafeInteger(response.total_count)) ||
        response.total_count < 0 || (total !== undefined && total !== response.total_count)) {
      throw new Error("CI Jobs API response malformed or changed while paginating");
    }
    total = response.total_count;
    if (response.jobs.length !== Math.min(PER_PAGE, total - rows.length) || rows.length > total) {
      throw new Error("CI Jobs API returned an incomplete page");
    }
    for (const row of response.jobs as ProofJob[]) {
      if (!validId(row?.id) || ids.has(row.id)) throw new Error("CI Jobs API job IDs are missing or duplicated");
      ids.add(row.id);
      rows.push(row);
    }
    if (rows.length === total) return rows;
  }
  throw new Error("CI Jobs API exceeded the pagination bound");
}

function verifyScope(rows: ProofJob[], run: ProofRun, exactAttempt: boolean) {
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

export function createProof(raw: unknown) {
  const profile = validateProofProfile(raw);
  const currentNames = [...profile.requiredJobs, ...profile.optionalJobs];
  const prior = profile.priorCheckoutInventory;
  const priorNames = prior && [...currentNames, ...prior.additionalRequiredJobs, ...prior.additionalOptionalJobs];
  const optional = new Set([...profile.optionalJobs, ...(prior?.additionalOptionalJobs ?? [])]);
  const policies = new Map(profile.jobEvidence.map((item) => [item.job, item]));
  const legacySummary = new Set(profile.legacySummaryJobs);
  const isOptionalNotRun = (job: ProofJob) => optional.has(job.name) && profile.optionalNotRunConclusions.includes(job.conclusion);
  const conflictingStartup = (job: ProofJob) => profile.holdStartup && job.conclusion === "success" &&
    job.steps.some(step => step?.conclusion === "startup_failure");
  const actualStepFailure = (job: ProofJob) => {
    // Runner startup on an explicitly interrupted lane is not an executed test.
    // A concrete failed/timed-out step is never masked, even on an older attempt.
    const interrupted = isOptionalNotRun(job) && (job.conclusion === "cancelled" || job.conclusion === "abandoned");
    return job.steps.some((step) => typeof step?.conclusion === "string" && STEP_FAILURE.has(step.conclusion) &&
      !((interrupted || (profile.holdStartup && job.conclusion === "success")) && step.conclusion === "startup_failure"));
  };
  const expectedPath = ".github/workflows/" + profile.workflowFile;

  async function readAttempt(requestPage: RequestPage, repo: string, run: ProofRun) {
    if (!validRun(run) || typeof repo !== "string" || !REPO_RE.test(repo) || repo.endsWith("/.") || repo.endsWith("/..")) {
      throw new Error("CI run or repository has no usable identity");
    }
    const path = "/repos/" + repo + "/actions/runs/" + run.id;
    const exact = await readJobs(requestPage, path + "/attempts/" + run.attempt + "/jobs");
    verifyScope(exact, run, true);
    let rows = exact;
    const selection = profile.generations ? selectGeneration(profile.generations.generations, exact) : undefined;
    const expected = selection?.kind === "selected" ? selection.era.requiredJobs : currentNames;
    // With a versioned inventory even a complete rerun must not mask mixed checkout generations.
    const uncertain = !!prior || !!profile.observedCheckoutInventory || selection?.kind === "unmarked" ||
      (selection?.kind === "mixed" && profile.generations?.mixedHistory === "always-read-history");
    if (run.attempt > 1 && (uncertain || exact.some(isOptionalNotRun) || expected.some((name) => !exact.some((j) => j.name === name)))) {
      const all = await readJobs(requestPage, path + "/jobs?filter=all");
      verifyScope(all, run, false);
      const current = new Map(all.filter((j) => j.run_attempt === run.attempt).map((j) => [j.name, j]));
      if (current.size !== exact.length || exact.some((j) => !sameJob(current.get(j.name), j))) {
        throw new Error("CI attempt and all-attempt views disagree");
      }
      if ((prior || profile.observedCheckoutInventory) && new Set(all.map(j => j.run_attempt)).size !== run.attempt) {
        throw new Error("versioned CI inventory lacks a prior attempt");
      }
      rows = all;
    }
    const current = await requestPage(path) as {
      id?: number; run_attempt?: number; status?: string; head_sha?: string;
      conclusion?: string | null; head_repository?: { full_name?: string } | null;
      head_branch?: string; event?: string; path?: string;
    } | null;
    if (current?.id !== run.id || current.run_attempt !== run.attempt || current.status !== "completed" ||
        current.head_sha !== run.sha || current.conclusion !== run.conclusion ||
        current.head_repository?.full_name !== repo || current.head_branch !== run.branch ||
        (run.event != null && current.event !== run.event) ||
        typeof current.path !== "string" || current.path.split("@")[0] !== expectedPath) {
      throw new Error("CI run changed while its attempt was being checked");
    }
    return rows;
  }

  function assess(run: ProofRun, rows: ProofJob[]): {
    outcome: ProofOutcome | "legacy-cover"; reasons: string[]; jobs: ProofJob[];
    notRun: string[]; declaredNotRun: string[]; generation?: string; historical?: boolean; observedLeg?: ObservedLeg;
  } {
    const notRun: string[] = [];
    const declaredNotRun: string[] = [];
    if (!validRun(run)) return { outcome: "unverified" as const, reasons: ["invalid CI run identity"], notRun, declaredNotRun, jobs: [] };
    try {
      verifyScope(rows, run, false);
    } catch (error) {
      return { outcome: "unverified" as const, reasons: [error instanceof Error ? error.message : String(error)], notRun, declaredNotRun, jobs: [] };
    }
    if (profile.observedCheckoutInventory) {
      const packed = assessObservedInventory(run, rows, profile.observedCheckoutInventory, profile.priorObservedCheckoutInventories);
      if (packed) return { ...packed, notRun, declaredNotRun };
    }
    if (profile.generations) {
      const result = assessGenerationRows(run, rows, profile.generations);
      if (result.outcome === "verified") {
        for (const evidence of profile.jobEvidence) {
          if (evidence.kind !== "not-run-marker") continue;
          const steps = result.jobs.find(job => job.name === evidence.job)?.steps.filter(step => step?.name === evidence.step);
          if (steps?.length !== 1 || steps[0]?.status !== "completed" || steps[0].conclusion !== "success") {
            return { ...result, outcome: "failure" as const, reasons: [evidence.job + ": explicit NotRun marker missing"], notRun, declaredNotRun: [] };
          }
          declaredNotRun.push(evidence.job);
        }
      }
      return { ...result, notRun, declaredNotRun };
    }
    const latest = new Map<string, ProofJob>();
    for (const job of rows) {
      const previous = latest.get(job.name);
      if (!previous || job.run_attempt > previous.run_attempt) latest.set(job.name, job);
    }
    const jobs = [...latest.values()];
    const verdict = (outcome: ProofOutcome, reasons: string[] = []) => ({ outcome, reasons, notRun, declaredNotRun, jobs });
    const hasMarker = (evidence: ProofJob[], marker: string) => evidence.some(j => j.steps.some(s => s?.name === marker));
    const priorMarked = prior && hasMarker(rows, prior.checkoutStep);
    if (priorMarked && hasMarker(rows, profile.checkoutStep)) return verdict("failure", ["mixed CI checkout inventories"]);
    const names = priorMarked && priorNames ? priorNames : currentNames;
    const checkoutStep = priorMarked ? prior.checkoutStep : profile.checkoutStep;
    const known = new Set(names);
    const directFailures = jobs.filter((job) => known.has(job.name) &&
      (actualStepFailure(job) || (!isOptionalNotRun(job) && NEGATIVE.has(job.conclusion))))
      .map((job) => job.name + ": " + (actualStepFailure(job) ? "step failure" : job.conclusion));
    if (directFailures.length) return verdict("failure", directFailures);
    // Any visible current marker identifies the generation, not proof of a pass:
    // the exact expected lanes and their successful markers are checked below.
    if (!hasMarker(jobs, checkoutStep)) {
      if (jobs.some((job) => legacySummary.has(job.name))) return verdict("unverified", ["legacy CI proof cannot attest the current generation"]);
      if (names.every((name) => latest.has(name))) return verdict("failure", ["all CI checkout guards are missing"]);
      return verdict("unverified", ["checkout proof unavailable"]);
    }
    const conflicts = jobs.filter(job => known.has(job.name) && conflictingStartup(job)).map(job => job.name);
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
          if (older && conflictingStartup(older)) conflicts.push(name);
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
      const marker = policy?.kind === "not-run-marker" ? policy.step : checkoutStep;
      const steps = job.steps.filter((step) => step?.name === marker);
      if (steps.length !== 1 || steps[0]?.status !== "completed" || steps[0]?.conclusion !== "success") {
        reasons.push(name + (policy ? ": explicit NotRun marker missing" : ": successful checkout proof missing"));
      } else if (policy) {
        declaredNotRun.push(name);
      }
    }
    for (const job of jobs) if (!known.has(job.name)) reasons.push(job.name + ": unexpected CI lane");
    if (reasons.length) return verdict("failure", reasons);
    if (conflicts.length) return verdict("contradictory-startup", conflicts.map(n => n + ": successful job contains startup_failure"));
    // Preserve the distinction: optional-only raw failures are not product
    // failures, but also cannot verify the run or close a tracked failure.
    if (run.conclusion === "failure" && notRun.length) return verdict("optional-not-run");
    return verdict(run.conclusion === "success" ? "verified" : "unverified");
  }

  return Object.freeze({ profile, readAttempt, assess });
}

