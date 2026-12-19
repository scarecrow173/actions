// Generation selection and evaluation are strict data-driven policy. A
// positive historical receipt is distinct from current successful evidence.
import { selectGeneration, validateGenerations, type GenerationPolicy } from "./proof-generations.ts";
import type { ProofJob, ProofRun } from "./proof.ts";

type Marker = Readonly<{ job: string; step: string }>;
type NativeStatus = "failure" | "skipped" | "cancelled" | "abandoned" | "timed_out" | "startup_failure" | "action_required";
type StepFailure = "failure" | "timed_out" | "startup_failure";
type Cover = Readonly<{
  markers: readonly Marker[];
  stepFailures: readonly StepFailure[];
  nativeFailureJobNames: readonly string[];
  nativeFailureConclusions: readonly NativeStatus[];
}>;
export type EraVerdictPolicy = Readonly<{
  requiredJobs: readonly string[];
  markers: readonly Marker[];
  stepFailures: readonly StepFailure[];
  proofOnNativeFailure: "failure" | "unverified";
  cover?: Cover;
  coverOnly?: boolean;
}>;
export type MultiGenerationProof = Readonly<{
  generations: GenerationPolicy;
  eras: ReadonlyMap<string, EraVerdictPolicy>;
  unmarked: string | "failure";
  mixed: "failure";
}>;
type Result = Readonly<{
  outcome: "verified" | "legacy-cover" | "failure" | "unverified";
  reasons: string[];
  jobs: ProofJob[];
  historical: boolean;
  generation: string;
}>;

function markerPassed(job: ProofJob | undefined, marker: string) {
  const steps = job?.steps.filter((step) => step?.name === marker);
  return steps?.length === 1 && steps[0]?.status === "completed" && steps[0].conclusion === "success";
}
function stepFailed(job: ProofJob, statuses: readonly string[]) {
  return job.steps.some((step) => typeof step?.conclusion === "string" && statuses.includes(step.conclusion));
}

// Call only with Jobs correlated by readProofAttempt (the function does not
// create API authority or operate on Issue state). Activity outside the
// current read scope must not be used to select or verify a proof generation.
export function assessGenerationRows(run: ProofRun, rows: readonly ProofJob[], policy: MultiGenerationProof): Result {
  const latest = new Map<string, ProofJob>();
  for (const row of rows) {
    const previous = latest.get(row.name);
    if (!previous || row.run_attempt > previous.run_attempt) latest.set(row.name, row);
  }
  const jobs = Array.from(latest.values());
  const selection = selectGeneration(policy.generations, rows);
  const generation = selection.kind === "selected" ? selection.era.id : selection.kind;
  const result = (outcome: Result["outcome"], reasons: string[] = [], historical = false): Result =>
    ({ outcome, reasons, jobs, historical, generation });
  if (run.conclusion !== "success" && run.conclusion !== "failure") {
    return result("unverified", ["run conclusion has no verification evidence"]);
  }
  if (selection.kind === "mixed") return result("failure", ["mixed CI proof generations"]);
  if (selection.kind === "unmarked" && policy.unmarked === "failure") {
    return result("failure", ["CI proof generation has no marker"]);
  }
  const era = policy.eras.get(selection.kind === "selected" ? selection.era.id : policy.unmarked);
  if (era === undefined || (selection.kind === "selected" &&
      (new Set(era.requiredJobs).size !== selection.era.requiredJobs.length ||
        selection.era.requiredJobs.some(name => !era.requiredJobs.includes(name))))) {
    throw new TypeError("generation verification requirements are missing or disagree");
  }
  const required = new Set(era.requiredJobs);
  if (era.cover && (era.coverOnly || run.conclusion === "success")) {
    const cover = era.cover;
    const nativeFailed = jobs.filter((job) => cover.nativeFailureJobNames.includes(job.name) &&
      (cover.nativeFailureConclusions.includes(job.conclusion as NativeStatus) || stepFailed(job, cover.stepFailures)));
    if (nativeFailed.length) {
      const reasons = nativeFailed.map((job) => job.name + ": " + (stepFailed(job, cover.stepFailures) ? "step failure" : job.conclusion));
      return result("failure", reasons, true);
    }
    const complete = run.conclusion === "success" && latest.size === required.size &&
      [...required].every((name) => {
        const job = latest.get(name);
        return job?.conclusion === "success" && !stepFailed(job, cover.stepFailures);
      }) && cover.markers.every(({ job, step }) => markerPassed(latest.get(job), step));
    return complete
      ? result("legacy-cover", ["historical receipt does not verify current CI"], true)
      : result("unverified", ["historical receipt has incomplete success evidence"], true);
  }
  const reasons = [];
  for (const name of required) {
    const job = latest.get(name);
    if (job == null) reasons.push(name + ": required lane missing");
    else if (job.conclusion !== "success") reasons.push(name + ": " + job.conclusion);
    else if (stepFailed(job, era.stepFailures)) reasons.push(name + ": step failure");
    else for (const marker of era.markers) {
      if (marker.job === name && !markerPassed(job, marker.step)) reasons.push(name + ": successful evidence marker missing");
    }
  }
  for (const job of jobs) if (!required.has(job.name)) reasons.push(job.name + ": unexpected CI lane");
  if (reasons.length) return result("failure", reasons);
  if (run.conclusion === "failure") return result(era.proofOnNativeFailure, ["native workflow reported failure"]);
  return result("verified");
}

function fields(raw: unknown, keys: string[], optional: string[] = []): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Object.getPrototypeOf(raw) !== Object.prototype ||
      keys.some(key => !Object.hasOwn(raw, key)) ||
      Reflect.ownKeys(raw).some(key => typeof key !== "string" || ![...keys,...optional].includes(key))) {
    throw new TypeError("unsupported generation proof fields");
  }
  return raw as Record<string,unknown>;
}
function list<T>(raw: unknown, allowed: readonly T[]): readonly T[] {
  if (!Array.isArray(raw) || raw.length > 250 || new Set(raw).size !== raw.length ||
      Array.from(raw).some(value => !allowed.includes(value))) throw new TypeError("invalid generation proof values");
  return Object.freeze([...raw]);
}
const stepStates = ["failure", "timed_out", "startup_failure"] as const;
const nativeStates = ["failure", "skipped", "cancelled", "abandoned", "timed_out", "startup_failure", "action_required"] as const;
function markerList(raw: unknown, jobs: readonly string[]) {
  if (!Array.isArray(raw) || raw.length > 250) throw new TypeError("invalid generation marker list");
  const seen = new Set<string>();
  return Object.freeze(Array.from(raw, value => {
    const item = fields(value, ["job","step"]);
    if (typeof item.job !== "string" || !jobs.includes(item.job) || typeof item.step !== "string" ||
        !item.step || item.step.length > 250 || item.step.trim() !== item.step ||
        /[\x00-\x1f\x7f]/.test(item.step) || seen.has(item.job + "\n" + item.step)) throw new TypeError("invalid generation marker");
    seen.add(item.job + "\n" + item.step);
    return Object.freeze({job:item.job,step:item.step});
  }));
}
export function validateGenerationProof(raw: unknown, required: readonly string[], checkout: string,
  exceptions: readonly {job: string; kind: string; step?: string}[]) {
  const input = fields(raw, ["observe","signals","conflicts","eras","mixed","unmarked","mixedHistory"]);
  if (input.mixed !== "failure" || typeof input.unmarked !== "string" ||
      (input.mixedHistory !== "always-read-history" && input.mixedHistory !== "read-history-when-incomplete") ||
      !Array.isArray(input.eras) || input.eras.length === 0 || input.eras.length > 64) throw new TypeError("invalid generation proof selector");
  const erasRaw = Array.from(input.eras, row => fields(row, ["id","anyOf","requiredJobs","markers","stepFailures","proofOnNativeFailure"],["cover","coverOnly"]));
  const generations = validateGenerations({observe:input.observe,signals:input.signals,conflicts:input.conflicts,
    eras:erasRaw.map(({id,anyOf,requiredJobs})=>({id,anyOf,requiredJobs}))});
  const eras = new Map<string, EraVerdictPolicy>();
  for (const [i, era] of erasRaw.entries()) {
    const {id, requiredJobs} = generations.eras[i]!;
    const markers = markerList(era.markers, requiredJobs);
    const stepFailures = list(era.stepFailures, stepStates);
    if (era.proofOnNativeFailure !== "failure" && era.proofOnNativeFailure !== "unverified") throw new TypeError("invalid native failure handling");
    if (era.coverOnly !== undefined && (era.coverOnly !== true || era.cover === undefined)) throw new TypeError("invalid historical only policy");
    let cover: Cover | undefined;
    if (era.cover !== undefined) {
      const config = fields(era.cover, ["markers","stepFailures","nativeFailureJobNames","nativeFailureConclusions"]);
      cover = Object.freeze({markers:markerList(config.markers, requiredJobs),stepFailures:list(config.stepFailures,stepStates),
        nativeFailureJobNames:list(config.nativeFailureJobNames,requiredJobs),nativeFailureConclusions:list(config.nativeFailureConclusions,nativeStates)});
    }
    if (cover === undefined) {
      // A past or current success that authorizes closing an Issue cannot
      // disregard a failed test just because its containing lane finished green.
      if (!stepFailures.includes("failure") || !stepFailures.includes("timed_out")) {
        throw new TypeError("passing generations must reject failed and timed-out steps");
      }
      const guardNames = required.filter(job => !exceptions.some(x => x.job === job));
      const guardSteps = new Set(markers.filter(x => guardNames.includes(x.job)).map(x=>x.step));
      const hasCompleteGuard = [...guardSteps].some(step =>
        generations.signals.some(signal => signal.kind === "step" && signal.name === step) &&
        guardNames.every(job => markers.some(marker=>marker.job===job && marker.step===step)));
      const hasNotRun = exceptions.filter(x=>x.kind==="not-run-marker").every(x=>markers.some(marker=>marker.job===x.job && marker.step===x.step));
      if (!hasCompleteGuard || !required.every(job=>requiredJobs.includes(job)) || !hasNotRun) throw new TypeError("passing generations must preserve checkout and explicit NotRun proofs");
    }
    eras.set(id,Object.freeze({requiredJobs,markers,stepFailures,
      proofOnNativeFailure:era.proofOnNativeFailure,cover,coverOnly:era.coverOnly===true}));
  }
  if (!generations.eras.some(era=>!eras.get(era.id)?.cover &&
      required.filter(job=>!exceptions.some(x=>x.job===job)).every(job=>eras.get(era.id)?.markers.some(m=>m.job===job && m.step===checkout)))) {
    throw new TypeError("current generation with the configured checkout marker is required");
  }
  if (input.unmarked !== "failure" && (!eras.has(input.unmarked) || eras.get(input.unmarked)?.cover)) throw new TypeError("unmarked proof cannot select a historical default");
  return Object.freeze({eras,generations,unmarked:input.unmarked,mixed:input.mixed,mixedHistory:input.mixedHistory});
}
