// A separately versioned packed inventory. Historical verification
// policies remain in force unless the new checkout marker is present.
import type { ProofJob, ProofRun } from "./proof.ts";

type Marker = Readonly<{ job: string; step: string }>;
type LegacySignals = Readonly<{ steps: readonly string[]; jobs: readonly string[]; generations: readonly string[] }>;

export type ObservedLeg = Readonly<{
  name: string;
  conclusion: "success" | "failure" | "timed_out" | "cancelled" | "skipped" | "abandoned" | "missing" | "unverified";
  reportedConclusion: string | null;
  runAttempt: number | null;
}>;

export type ObservedInventory = Readonly<{
  generation: string;
  checkoutStep: string;
  requiredJobs: readonly string[];
  observedJob: string;
  markers: readonly Marker[];
  legacy: LegacySignals;
}>;

type PackedVerdict = {
  outcome: "verified" | "failure" | "unverified";
  reasons: string[];
  jobs: ProofJob[];
  generation: string;
  observedLeg?: ObservedLeg;
};

const distinct = (list: readonly unknown[]) => new Set(list).size === list.length;
const ownPlain = (raw: unknown, keys: readonly string[]): raw is Record<string, unknown> =>
  raw !== null && typeof raw === "object" &&
  (Object.getPrototypeOf(raw) === Object.prototype || Object.getPrototypeOf(raw) === null) &&
  Reflect.ownKeys(raw).length === keys.length && keys.every(k => Object.hasOwn(raw, k));
const validText = (value: unknown): value is string => typeof value === "string" &&
  value.length > 0 && value.length <= 250 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
const FAILED = ["failure", "timed_out", "startup_failure"];

export function validateObservedInventory(raw: unknown, legacy: LegacySignals): ObservedInventory {
  if (!ownPlain(raw, ["generation", "checkoutStep", "requiredJobs", "observedJob", "markers"])) {
    throw new TypeError("invalid observed checkout inventory");
  }
  const {generation, checkoutStep, requiredJobs, observedJob} = raw;
  if (typeof generation !== "string" || !/^v[1-9][0-9]{0,8}$/.test(generation) || legacy.generations.includes(generation) ||
      !validText(checkoutStep) || legacy.steps.includes(checkoutStep) || !validText(observedJob) ||
      legacy.jobs.includes(observedJob) || !Array.isArray(requiredJobs) || !requiredJobs.length ||
      requiredJobs.length > 250 || !Array.from(requiredJobs).every(validText) || !distinct(requiredJobs) ||
      requiredJobs.includes(observedJob) || requiredJobs.some(name => legacy.jobs.includes(name))) {
    throw new TypeError("observed checkout inventory requires distinct generations, checkout markers and job roles");
  }
  if (!Array.isArray(raw.markers) || raw.markers.length > 1000 || raw.markers.length < requiredJobs.length) {
    throw new TypeError("observed checkout inventory requires actual verification steps for every required job");
  }
  const markers = Array.from(raw.markers, (value): Marker => {
    if (!ownPlain(value, ["job", "step"]) || !validText(value.job) || !requiredJobs.includes(value.job) ||
        !validText(value.step) || value.step === checkoutStep || legacy.steps.includes(value.step)) {
      throw new TypeError("invalid required step in observed checkout inventory");
    }
    return Object.freeze({ job: value.job, step: value.step });
  });
  if (!distinct(markers.map(({job, step}) => JSON.stringify([job, step]))) ||
      requiredJobs.some(name => !markers.some(marker => marker.job === name))) {
    throw new TypeError("duplicated or missing required verification steps in observed checkout inventory");
  }
  return Object.freeze({generation, checkoutStep, requiredJobs: Object.freeze([...requiredJobs]), observedJob,
    markers: Object.freeze(markers), legacy});
}

const hasStep = (job: ProofJob, name: string) => job.steps.some(step => step?.name === name);
const stepPassed = (job: ProofJob, name: string) => {
  const matches = job.steps.filter(step => step?.name === name);
  return matches.length === 1 && matches[0]?.status === "completed" && matches[0].conclusion === "success";
};

function observe(job: ProofJob | undefined, policy: ObservedInventory): ObservedLeg {
  const reportedConclusion = job?.conclusion ?? null;
  let conclusion: ObservedLeg["conclusion"] = "unverified";
  if (job === undefined) conclusion = "missing";
  else if (reportedConclusion === "success") {
    if (job.steps.some(step => step?.conclusion === "failure")) conclusion = "failure";
    else if (job.steps.some(step => step?.conclusion === "timed_out")) conclusion = "timed_out";
    else if (!job.steps.some(step => step?.conclusion === "startup_failure") && stepPassed(job, policy.checkoutStep)) conclusion = "success";
  } else if (reportedConclusion === "failure" || reportedConclusion === "timed_out" ||
             reportedConclusion === "cancelled" || reportedConclusion === "abandoned" || reportedConclusion === "skipped") {
    conclusion = reportedConclusion;
  }
  return {name: policy.observedJob, conclusion, reportedConclusion, runAttempt: job?.run_attempt ?? null};
}

export function assessObservedInventory(run: ProofRun, rows: ProofJob[], current: ObservedInventory,
    history: readonly ObservedInventory[] = []): PackedVerdict | undefined {
  const selected = [current, ...history].filter(p => rows.some(job => hasStep(job, p.checkoutStep)));
  const policy = selected[0];
  if (!policy) return undefined;
  const latest = new Map<string, ProofJob>();
  for (const job of rows) {
    const earlier = latest.get(job.name);
    if (!earlier || job.run_attempt > earlier.run_attempt) latest.set(job.name, job);
  }
  const jobs = [...latest.values()];
  const base = { jobs, generation: policy.generation };
  if (selected.length > 1 || rows.some(job => policy.legacy.jobs.includes(job.name) ||
      policy.legacy.steps.some(marker => hasStep(job, marker)))) {
    return { ...base, outcome: "unverified", reasons: ["mixed CI checkout inventories"] };
  }
  const reasons: string[] = [];
  for (const name of policy.requiredJobs) {
    const job = latest.get(name);
    if (!job) reasons.push(name + ": required lane missing");
    else if (job.conclusion !== "success") reasons.push(name + ": " + job.conclusion);
    else if (job.steps.some(step => typeof step?.conclusion === "string" && FAILED.includes(step.conclusion))) {
      reasons.push(name + ": step failure");
    } else if (!stepPassed(job, policy.checkoutStep)) reasons.push(name + ": successful checkout proof missing");
    else for (const marker of policy.markers) {
      if (marker.job === name && !stepPassed(job, marker.step)) reasons.push(name + ": required step not successful: " + marker.step);
    }
  }
  for (const job of jobs) {
    if (!policy.requiredJobs.includes(job.name) && job.name !== policy.observedJob) reasons.push(job.name + ": unexpected CI lane");
  }
  const observedLeg = observe(latest.get(policy.observedJob), policy);
  if (reasons.length) return { ...base, outcome: "failure", reasons, observedLeg };
  const explainsFailure = observedLeg.runAttempt === run.attempt && observedLeg.conclusion === observedLeg.reportedConclusion &&
    (observedLeg.conclusion === "failure" || observedLeg.conclusion === "timed_out");
  if (run.conclusion === "success" || (run.conclusion === "failure" && explainsFailure)) {
    return { ...base, outcome: "verified", reasons, observedLeg };
  }
  return { ...base, outcome: "unverified", reasons: ["workflow conclusion not explained by the observed leg"], observedLeg };
}
