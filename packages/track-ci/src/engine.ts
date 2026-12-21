// Generic CI failure Issue tracker and history reconciliation.
// Adapted from scarecrow173/ruviform ci/tracker/tracker.mjs; keep issue marker compatibility.
import { execFileSync } from "node:child_process";
import type { ObservedLeg, ProofRun } from "@scarecrow173/actions-core/proof";

export interface TrackerScope {
  repo: string; workflow: string; workflowFile: string; branch: string;
  label: string; allowedEvents: string[]; title?: string;
}
type ScopeInput = Partial<TrackerScope>;
type MarkerScope = Pick<TrackerScope, "repo" | "workflow" | "branch">;
type RunKind = "success" | "failure" | "operational" | "pending" | "unknown" | "observed";
type Order = "newer" | "stale" | "same" | "ambiguous";
type Coverage = "identical" | "ahead" | "behind" | "diverged";
type RawRepository = { full_name?: unknown; fork?: unknown };
type RawRun = {
  id?: unknown; head_sha?: unknown; html_url?: unknown; conclusion?: unknown;
  event?: unknown; run_attempt?: unknown; updated_at?: unknown; run_started_at?: unknown;
  head_branch?: unknown; head_repository?: RawRepository | null; repository?: RawRepository | null;
  status?: unknown; path?: unknown; name?: unknown;
};
type RawPayload = { workflow_run?: RawRun; action?: unknown; repository?: RawRepository | null };
type RunKey = { id?: number | null; runId?: number | null; attempt?: number | null; updatedAt?: string | null };
type RunRef = { runId: number | null | undefined; attempt: number; updatedAt: string | null };
type AnyRun = RunKey & {
  id?: number | null; sha?: string | null; url?: string | null; conclusion?: string | null;
  event?: unknown; branch?: unknown; repo?: unknown; status?: unknown; pending?: boolean;
  startedAt?: string | null; src?: string; fullCiVerification?: string; proofGeneration?: string;
  optionalNotRunJobs?: readonly string[]; declaredNotRunJobs?: readonly string[];
  observedLeg?: ObservedLeg; rawConclusion?: string | null;
};
type FullRun = AnyRun & { id: number; sha: string; attempt: number };
type Candidate = { kind: RunKind; run: AnyRun };
type Newest = Candidate & { ambiguous: boolean };
type Classification =
  | { kind: "skip"; reason: string; run?: never }
  | { kind: "reconcile"; reason?: never; run?: never }
  | { kind: RunKind; reason?: never; run: FullRun };
type Job = { name?: unknown; conclusion?: unknown };
type Issue = { pull_request?: unknown; number?: number; body?: unknown };
type Verification = { outcome: string; historical?: boolean; generation?: string; jobs?: readonly Job[]; reasons?: readonly string[]; notRun?: readonly string[]; declaredNotRun?: readonly string[];
  observedLeg?: ObservedLeg };
export type TrackerHistoryPolicy = Readonly<{
  frontier: "proof" | "native-failure";
  budget: number;
}>;

/** Opt-in only: the default tracker continues to use its existing fixed-point scan. */
export function validateTrackerHistoryPolicy(raw: unknown): TrackerHistoryPolicy | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw) ||
      Reflect.ownKeys(raw).some((key) => key !== "frontier" && key !== "budget"))
    throw new TypeError("invalid tracker history policy fields");
  const { frontier, budget = 12 } = raw as { frontier?: unknown; budget?: unknown };
  if ((frontier !== "proof" && frontier !== "native-failure") || typeof budget !== "number" ||
      !Number.isSafeInteger(budget) || budget < 1 || budget > 50)
    throw new TypeError("invalid tracker history policy frontier or budget");
  return Object.freeze({ frontier, budget });
}

export interface TrackerProof<Attempt = unknown> {
  profile: { workflowFile: string; observedCheckoutInventory?: { generation: string }; priorObservedCheckoutInventories?: readonly { generation: string }[] };
  readAttempt(request: (path: string) => unknown, repo: string, run: ProofRun): Promise<Attempt>;
  assess(run: ProofRun, attempt: Attempt): Verification;
}
type HistoryEntry = { kind: string; runId?: number | null; attempt?: number | null; updatedAt?: string | null; sha?: string | null; conclusion?: string | null; at?: unknown; src: string };
type Failure = {
  runId?: number | null; sha?: string | null; attempt?: number | null; updatedAt?: string | null;
  runUrl?: string | null; conclusion?: string | null; firstSha?: string | null; firstAt?: string | null;
  lastAt?: string | null; jobs?: Job[];
};
type State = { latest?: RunRef | null; failure?: Failure; history?: HistoryEntry[]; operationalNote?: string | null };
type CurrentState = State & { latest: RunRef; failure: Failure; history: HistoryEntry[] };
type RawState = State & { latestRunId?: number; latestAttempt?: number };
type Marker = { scope: MarkerScope; state: CurrentState };
type Managed = { number: number; marker: Marker };
type Recovery = Pick<Failure, "sha" | "runId" | "attempt" | "runUrl">;
type Action =
  | { type: "noop"; reason: string; issue?: never; recovery?: never }
  | { type: "close-duplicate"; issue: number; canonical: number | null; reason?: never; recovery?: never }
  | { type: "create"; issue?: number | null; state: State; reason?: never; recovery?: never }
  | { type: "update" | "merge-state"; issue: number; state: State; reason?: never; recovery?: never }
  | { type: "close-recovered"; issue: number; recovery: Recovery; reason?: never };
export interface TrackerResult {
  scope: TrackerScope; dryRun: boolean; mode: "reconcile" | "event";
  classified: Classification; effective: Newest | null; canonical: number | null;
  actions: Action[]; applied: Action[]; mainHead: string | null;
}
type IssueData = { title: string; body: string; labels: string[] };
export interface TrackerClient<Attempt = unknown> {
  listOpenIssues(label: string): Promise<Issue[]>;
  getRunHistory(opts: { workflowFile: string; branch: string }): Promise<RawRun[]>;
  getFullCiAttempt(run: ProofRun): Promise<Attempt>;
  getRunJobs(runId: number, attempt: number): Promise<Job[]>;
  compareCommits(base: string, head: string): Promise<Coverage>;
  getBranchHead(branch: string): Promise<{sha: unknown}>;
  ensureLabel(name: string, color: string): Promise<void>;
  createIssue(issue: IssueData): Promise<Issue>;
  updateIssue(number: number, issue: Omit<IssueData, "labels">): Promise<unknown>;
  addComment(number: number, body: string): Promise<unknown>;
  closeIssue(number: number): Promise<unknown>;
}
export type GhExecFile = (file: string, args: string[], options: { encoding: "utf8"; maxBuffer?: number }) => string;



// ---------------------------------------------------------------- scope ---

export const TRACKER_LABEL = "ci-failure";
export const LABEL_COLOR = "d93f0b";
export const MARKER_TAG = "ci-issue-tracker";
export const HISTORY_LIMIT = 10;
// Size each GitHub response independently of the total history we can verify.
export const HISTORY_PAGE_SIZE = 50;
const MAX_HISTORY_RUNS = 3_000;
export const MAX_HISTORY_PAGES = Math.ceil(MAX_HISTORY_RUNS / HISTORY_PAGE_SIZE);
const FILTERED_HISTORY_CAP = 1000;

// The default events are push and workflow_dispatch. A caller can opt into another event.
// `pull_request`/`merge_group`/`schedule`/anything else is skipped — the
// allowlist is deliberate so a new trigger added to a tracked workflow
// cannot silently become tracked evidence.
export const ALLOWED_EVENTS = ["push", "workflow_dispatch"];

// Issue identity is carried by the historical marker, not the title.
export function issueTitle(scope: TrackerScope) {
  const what = sanitizeText(scope.title ?? scope.workflow, 60);
  return `[CI failure][${sanitizeText(scope.branch, 60)}] ${what || "workflow"} failed`;
}

// Conclusions that mean "the run finished without verifying" — the failure
// side of the tracker. `timed_out`/`startup_failure` never verified either.
// Everything else (`cancelled`, `skipped`, `neutral`, `stale`,
// `action_required`, null, unknown) is operational: not success, and not a
// reason to open a failure issue.
export const FAILURE_CONCLUSIONS = ["failure", "timed_out", "startup_failure"];
export const HONORED_CONCLUSIONS = [
  "success",
  "failure",
  "timed_out",
  "startup_failure",
  "cancelled",
  "skipped",
  "neutral",
  "stale",
  "action_required",
];

// ------------------------------------------------------------ sanitize ---

const SHA_RE = /^[0-9a-f]{40}$/;
const ISO_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,30}))?(Z|([+-])(\d{2}):?(\d{2}))$/;

// Compare chronological instants, not RFC3339 string representations.
// Parse the local calendar first to reject dates JS would silently roll
// into the next month; retain fractions without rounding to milliseconds.
function instant(value: unknown): [number, string] | null {
  const m = typeof value === "string" ? ISO_RE.exec(value) : null;
  if (m == null) return null;
  const local = Date.parse(m[1] + "Z");
  if (!Number.isFinite(local) || new Date(local).toISOString().slice(0, 19) !== m[1]) return null;
  if (m[3] === "Z") return [local, (m[2] ?? "").replace(/0+$/, "")];
  const hours = Number(m[5]);
  const minutes = Number(m[6]);
  if (hours >= 24 || minutes >= 60) return null;
  const offset = (hours * 60 + minutes) * 60_000 * (m[4] === "-" ? -1 : 1);
  return [local - offset, (m[2] ?? "").replace(/0+$/, "")];
}

function cmp<T extends string | number>(a: T, b: T) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareInstants(left: unknown, right: unknown) {
  const a = instant(left);
  const b = instant(right);
  if (a == null || b == null) return a == null && b == null ? 0 : a == null ? -1 : 1;
  return cmp(a[0], b[0]) || cmp(a[1], b[1]);
}

export function sanitizeSha(v: unknown) {
  return typeof v === "string" && SHA_RE.test(v) ? v : null;
}

export function sanitizeUrl(v: unknown) {
  if (typeof v !== "string" || v.length > 500) return null;
  if (!v.startsWith("https://github.com/")) return null;
  // printable ASCII only — no control characters or whitespace tricks.
  if (!/^[\x21-\x7e]+$/.test(v)) return null;
  return v;
}

// Free-form text taken from API metadata (job names, branch names, OS
// labels). Strip control characters, `|` (table injection), and backticks;
// bound the length.
export function sanitizeText(v: unknown, max = 100) {
  if (typeof v !== "string") return "";
  const cleaned = v.replace(/[\x00-\x1f\x7f|`]/g, "").trim();
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
}

export function sanitizeConclusion(v: unknown) {
  return typeof v === "string" && HONORED_CONCLUSIONS.includes(v) ? v : "unknown";
}

export function sanitizeRunId(v: unknown) {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;
}

function sanitizeIso(v: unknown) {
  return typeof v === "string" && instant(v) != null ? v : null;
}

// ----------------------------------------------------------- classify ----

export function createTrackerScope({
  repo, workflow, workflowFile, branch, allowedEvents = ALLOWED_EVENTS, label = TRACKER_LABEL, title,
}: ScopeInput = {}): TrackerScope {
  assertRepo(repo);
  if (typeof workflow !== "string" || workflow.trim() !== workflow || !workflow || sanitizeText(workflow, 200) !== workflow)
    throw new Error("workflow must be a nonempty display name without markup or control characters");
  if (typeof workflowFile !== "string" || !/^[\w.-]+\.ya?ml$/.test(workflowFile))
    throw new Error("workflowFile must be a workflow filename, not a path");
  if (typeof branch !== "string" || !/^[\w./-]+$/.test(branch) || branch.startsWith("/") || branch.includes(".."))
    throw new Error("branch must be an ordinary GitHub branch name");
  if (typeof label !== "string" || !/^[a-zA-Z0-9_ .-]{1,50}$/.test(label) || label.trim() !== label)
    throw new Error("label must be a nonempty GitHub label");
  if (!Array.isArray(allowedEvents) || !allowedEvents.length || allowedEvents.some((e) => typeof e !== "string" || !/^[a-z_]+$/.test(e)))
    throw new Error("allowedEvents must contain explicit event names");
  return { repo, workflow, workflowFile, branch, allowedEvents: [...new Set(allowedEvents)], label, title };
}

function assertRepo(repo: unknown): asserts repo is string {
  if (typeof repo !== "string" || !/^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+$/.test(repo) || repo.endsWith("/.") || repo.endsWith("/.."))
    throw new Error("repo must be owner/name");
}

function matchesWorkflowPath(actual: string, file: string) {
  const [path] = actual.split("@", 1);
  return path === file || path === `.github/workflows/${file}`;
}

// success | failure | operational for any conclusion value.
export function kindOfConclusion(conclusion: unknown) {
  const c = sanitizeConclusion(conclusion);
  if (c === "success") return "success";
  if (FAILURE_CONCLUSIONS.includes(c)) return "failure";
  return "operational";
}

// Normalize a raw workflow_run-shaped record (event payload or runs-list
// item) into the internal run shape. Returns null on malformed metadata.
function normalizeRun(wr: RawRun | null | undefined, _scope: TrackerScope): FullRun | null {
  if (wr == null || typeof wr !== "object") return null;
  const id = sanitizeRunId(wr.id);
  const sha = sanitizeSha(wr.head_sha);
  if (id == null || sha == null) return null;
  return {
    id,
    sha,
    url: sanitizeUrl(wr.html_url),
    conclusion: typeof wr.conclusion === "string" ? wr.conclusion : null,
    event: wr.event,
    attempt: sanitizeRunId(wr.run_attempt) ?? 1,
    updatedAt: sanitizeIso(wr.updated_at),
    startedAt: sanitizeIso(wr.run_started_at),
    branch: wr.head_branch,
    repo: wr.head_repository?.full_name ?? null,
    status: wr.status ?? null,
  };
}

// Classify a raw runs-list record into three dispositions:
//   "out"     — a PRESENT field proves exclusion (other repo, fork head,
//               other branch, disallowed event, other workflow file/name):
//               dropped, never evidence.
//   "in"      — every essential field is present and matches scope (repo,
//               branch, event, workflow identity, id, sha, attempt,
//               updated_at, status). A `completed` record is evidence
//               classified by conclusion; any OTHER status — queued,
//               in_progress, requested, waiting, pending, or an
//               unrecognized value — is a live run whose completion still
//               lies in the FUTURE, so it is `pending` evidence that can
//               never promote a success to a close.
//   "unknown" — scope or ordering cannot be proven (missing/unusable id,
//               sha, run_attempt, updated_at, status, repo, branch, event,
//               or workflow identity): fail-closed evidence — it blocks
//               every close and prevents resolved-suppression, and is
//               never itself a success, failure, or issue trigger.
export function classifyHistoryRecord(raw: RawRun | null | undefined, scope: TrackerScope): { disposition: "out" } | { disposition: "in"; run: FullRun } | { disposition: "unknown"; run: AnyRun } {
  const partial = {
    id: sanitizeRunId(raw?.id) ?? null,
    sha: sanitizeSha(raw?.head_sha) ?? null,
    attempt: sanitizeRunId(raw?.run_attempt) ?? null,
    updatedAt: sanitizeIso(raw?.updated_at) ?? null,
    conclusion: null,
  };
  const unknown = { disposition: "unknown" as const, run: partial };
  if (raw == null || typeof raw !== "object") return unknown;
  const headRepo = raw.head_repository?.full_name ?? null;
  const parentRepo = raw.repository?.full_name ?? null;
  const path = typeof raw.path === "string" ? raw.path : null;
  const wname = typeof raw.name === "string" ? raw.name : null;
  if (
    (headRepo != null && headRepo !== scope.repo) ||
    (parentRepo != null && parentRepo !== scope.repo) ||
    (raw.head_branch != null && raw.head_branch !== scope.branch) ||
    (raw.event != null && !scope.allowedEvents.some((allowed) => allowed === raw.event)) ||
    (path != null && !matchesWorkflowPath(path, scope.workflowFile)) ||
    (wname != null && wname !== scope.workflow)
  ) {
    return { disposition: "out" };
  }
  const provable =
    headRepo === scope.repo &&
    raw.head_repository?.fork !== true &&
    raw.head_branch === scope.branch &&
    scope.allowedEvents.some((allowed) => allowed === raw.event) &&
    (path != null || wname != null) &&
    typeof raw.status === "string" &&
    partial.id != null &&
    partial.sha != null &&
    partial.attempt != null &&
    partial.updatedAt != null;
  if (!provable) return unknown;
  const run = normalizeRun(raw, scope);
  if (run == null) return unknown;
  if (run.status !== "completed") return { disposition: "in", run: { ...run, pending: true } };
  return { disposition: "in", run };
}

// A completed run is eligible only on the configured repository and
// branch via an allowed event. Anything else — fork
// runs, PR auxiliary runs, other branches, non-completed actions — is a
// hard `skip` and must not touch issues.
export function classifyRun(input: unknown, scope: TrackerScope): Classification {
  const payload = input as RawPayload | null | undefined;
  const wr = payload?.workflow_run;
  const skip = (reason: string): Classification => ({ kind: "skip", reason });
  if (payload?.action !== "completed") return skip(`action:${sanitizeText(payload?.action) || "missing"}`);
  if (wr == null || typeof wr !== "object") return skip("no-workflow_run");
  if (wr.head_repository?.full_name !== scope.repo || wr.head_repository?.fork === true ||
      (payload?.repository?.full_name != null && payload.repository.full_name !== scope.repo) ||
      (wr.repository?.full_name != null && wr.repository.full_name !== scope.repo)) {
    return skip(`repo:${sanitizeText(wr.head_repository?.full_name, 200) || "unknown"}`);
  }
  if (wr.head_branch !== scope.branch) {
    return skip(`branch:${sanitizeText(wr.head_branch) || "unknown"}`);
  }
  // Workflow identity must match the scope: the workflow_run trigger can
  // watch several workflows, and a same-named workflow file elsewhere (or
  // a renamed workflow) must never feed the wrong scope's evidence. Each
  // present field must match and at least one must be present — a payload
  // with no identity at all is malformed → skip (the reconcile entry heals
  // any missed notification from authoritative history).
  const wpath = typeof wr.path === "string" ? wr.path : null;
  const wname = typeof wr.name === "string" ? wr.name : null;
  if (
    (wpath == null && wname == null) ||
    (wpath != null && !matchesWorkflowPath(wpath, scope.workflowFile)) ||
    (wname != null && wname !== scope.workflow)
  ) {
    return skip(`workflow:${sanitizeText(wname ?? wpath, 200) || "unknown"}`);
  }
  if (!scope.allowedEvents.some((allowed) => allowed === wr.event)) {
    return skip(`event:${sanitizeText(wr.event) || "unknown"}`);
  }
  // action === "completed" must agree with the run status — a missing or
  // contradicting status is a malformed payload, not evidence.
  if (wr.status !== "completed") {
    return skip(`status:${sanitizeText(wr.status) || "missing"}`);
  }
  const run = normalizeRun(wr, scope);
  if (run == null || sanitizeRunId(wr.run_attempt) == null) {
    return skip("malformed-run-metadata");
  }
  return { kind: kindOfConclusion(run.conclusion), run };
}

// ------------------------------------------------------------- marker ----

const MARKER_RE = new RegExp(`^\\s*<!--\\s*${MARKER_TAG}:([\\s\\S]*?)-->`);

// The stable identity: a JSON marker as the first HTML comment of the issue
// body, carrying scope + machine state. Issues carrying the label but no
// parseable marker (or a marker for a different scope) are foreign and must
// never be modified.
export function renderMarker(scope: TrackerScope, state: State) {
  const json = JSON.stringify({
    v: 1,
    scope: { repo: scope.repo, workflow: scope.workflow, branch: scope.branch },
    state,
  })
    // Angle brackets only occur inside JSON string literals, so escaping
    // them keeps the JSON valid while making `-->` / `<!--` sequences
    // impossible — a hostile job name can never break out of the comment.
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e");
  return `<!-- ${MARKER_TAG}:${json} -->`;
}

// A run reference is one atomic ordering tuple — never assembled by
// field-wise max (mixing fields from different runs fabricates a run that
// never existed).
function refOf(run: RunKey): RunRef {
  return {
    runId: run.id ?? run.runId,
    attempt: run.attempt ?? 1,
    updatedAt: run.updatedAt ?? null,
  };
}

// Backward-compatible marker state: `latest` is the canonical tuple form;
// legacy `latestRunId`/`latestAttempt` flat fields are mapped in (their
// updatedAt is unknown → cross-run order becomes ambiguous → conservative).
function normalizeState(state: RawState | null | undefined): CurrentState | null {
  if (state == null || typeof state !== "object") return null;
  const failure = state.failure;
  if (
    failure == null ||
    !Number.isSafeInteger(failure.runId) ||
    !SHA_RE.test(failure.sha ?? "")
  ) {
    return null;
  }
  let latest = state.latest;
  if (!Number.isSafeInteger(latest?.runId)) {
    latest = Number.isSafeInteger(state.latestRunId)
      ? { runId: state.latestRunId, attempt: state.latestAttempt ?? 1, updatedAt: null }
      : null;
  }
  if (latest == null) return null;
  return {
    latest,
    failure: { ...failure, attempt: failure.attempt ?? 1, updatedAt: failure.updatedAt ?? null },
    history: Array.isArray(state.history) ? state.history : [],
    operationalNote: state.operationalNote ?? null,
  };
}

export function parseMarker(body: unknown) {
  if (typeof body !== "string") return null;
  const m = MARKER_RE.exec(body);
  if (m == null) return null;
  let parsed: { v?: unknown; scope?: MarkerScope; state?: RawState } | null;
  try {
    parsed = JSON.parse(m[1]);
  } catch {
    return null;
  }
  if (parsed?.v !== 1 || parsed.scope == null || parsed.state == null) return null;
  const { scope, state } = parsed;
  if (
    typeof scope.repo !== "string" ||
    typeof scope.workflow !== "string" ||
    typeof scope.branch !== "string"
  ) {
    return null;
  }
  const normalized = normalizeState(state);
  if (normalized == null) return null;
  return { scope, state: normalized };
}

// ---------------------------------------------------------- ordering -----

// Ordering between a candidate run and a stored reference.
//   "newer"     — the candidate is provably later evidence
//   "stale"     — the candidate is provably older evidence
//   "same"      — identical (id, attempt)
//   "ambiguous" — different runs whose completion order cannot be proven
//                 (equal or missing updated_at): never treated as success.
//
// run: {id, attempt, updatedAt}; ref: {runId, attempt, updatedAt}.
// Same id → attempt is authoritative (attempts are strictly sequential).
// Different ids → updated_at is the completion-order signal; a rerun of an
// old run can land after a newer run, which (id, attempt) alone misses.
export function compareRunOrder(run: RunKey, ref?: RunRef | Failure | null): Order {
  if (ref == null) return "newer";
  const rid = run.id ?? run.runId;
  const ra = run.attempt ?? 1;
  const refAttempt = ref.attempt ?? 1;
  if (rid === ref.runId) {
    if (ra > refAttempt) return "newer";
    if (ra < refAttempt) return "stale";
    return "same";
  }
  if (instant(run.updatedAt) == null || instant(ref.updatedAt) == null) return "ambiguous";
  const order = compareInstants(run.updatedAt, ref.updatedAt);
  return order > 0 ? "newer" : order < 0 ? "stale" : "ambiguous";
}

// State advancement tolerates ambiguity by falling back to run-id
// monotonicity (a higher id was created later). CLOSE decisions never use
// this — they require strict "newer".
function orderForState(run: RunKey, ref?: RunRef | Failure | null) {
  const o = compareRunOrder(run, ref);
  if (o !== "ambiguous") return o;
  const rid = run.id ?? run.runId;
  return (rid as number) > (ref?.runId as number) ? "newer" : (rid as number) < (ref?.runId as number) ? "stale" : "same";
}

// Strict close-order predicate: ambiguity is not newer.
export function isNewerRun(run: RunKey, ref?: RunRef | Failure | null) {
  return compareRunOrder(run, ref) === "newer";
}

export function scopeMatches(markerScope: MarkerScope, scope: TrackerScope) {
  return (
    markerScope.repo === scope.repo &&
    markerScope.workflow === scope.workflow &&
    markerScope.branch === scope.branch
  );
}

// ---------------------------------------------------------- evidence -----

// Deterministic argmax key — picks a representative; NOT an ordering proof.
// Ordering proofs go through compareRunOrder and may answer "ambiguous".
function compareSortKey(a: RunKey, b: RunKey) {
  return compareInstants(a.updatedAt, b.updatedAt) ||
    cmp((a.id ?? a.runId) as number, (b.id ?? b.runId) as number) || cmp(a.attempt ?? 1, b.attempt ?? 1);
}

// Newest candidate by deterministic argmax, plus an `ambiguous` flag set
// when any same-rank competitor is a different run whose order vs the top
// cannot be proven. `ambiguous` never permits a success decision.
function pickNewest(candidates: Candidate[]) {
  const list = candidates.filter((c) => c?.run != null);
  if (list.length === 0) return null;
  const sorted = [...list].sort((x, y) => compareSortKey(y.run, x.run));
  const top = sorted[0];
  const ambiguous = sorted
    .slice(1)
    .some((c) => c.run.id !== top.run.id && compareRunOrder(top.run, refOf(c.run)) === "ambiguous");
  return { kind: top.kind, run: top.run, ambiguous };
}

// Merge per-run latest-attempt records by run id: for each id keep the
// record with the highest attempt; for equal attempts prefer `preferred`
// (the incoming event — authoritative for the attempt it reports).
function mergeRunRecords(records: (FullRun | null | undefined)[], preferred?: FullRun | null) {
  const byId = new Map<number, FullRun>();
  for (const r of records) {
    if (r == null) continue;
    const cur = byId.get(r.id);
    if (cur == null || r.attempt > cur.attempt || (r.attempt === cur.attempt && r === preferred)) {
      byId.set(r.id, r);
    }
  }
  return [...byId.values()];
}

// Merge marker states across duplicate managed issues: adopt the marker
// whose `failure` is the newest wholesale (never field-wise mixed), take
// the newest `latest` the same way, and union histories by
// (kind, runId, attempt) sorted by `at`, capped.
export function mergeMarkerStates(states: CurrentState[]) {
  const normalized = states.map((s) => normalizeState(s)).filter((s) => s != null);
  if (normalized.length === 0) return null;
  const newestFailure = normalized
    .map((s) => s.failure)
    .sort((a, b) => compareSortKey(refOf(b), refOf(a)))[0];
  const newestLatest = normalized
    .map((s) => s.latest)
    .sort((a, b) => compareSortKey(b, a))[0];
  const owner = normalized.find((s) => s.failure === newestFailure);
  const seen = new Set();
  const history = normalized
    .flatMap((s) => s.history)
    .filter((h) => {
      const k = `${h.kind}:${h.runId}:${h.attempt ?? 1}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((a, b) => compareInstants(a.at, b.at))
    .slice(-HISTORY_LIMIT);
  return { ...owner!, latest: newestLatest, history };
}

// ------------------------------------------------------------ body -------

function jobRows(jobs?: Job[]) {
  if (!Array.isArray(jobs) || jobs.length === 0) return ["(no job data)"];
  return jobs.map(
    (j) => `| ${sanitizeText(j.name) || "?"} | ${sanitizeConclusion(j.conclusion)} |`,
  );
}

function historyRows(history?: HistoryEntry[]) {
  return (history ?? []).map(
    (h) =>
      `| ${h.runId}a${h.attempt ?? 1} | \`${sanitizeSha(h.sha) ?? "?"}\` | ${sanitizeConclusion(h.conclusion)} | ${sanitizeText(h.kind)} | ${sanitizeIso(h.at) ?? "?"} |`,
  );
}

// Human-readable body. Everything dynamic is sanitized before it lands —
// the marker line carries the machine state and stays decoration-free.
export function renderBody(scope: TrackerScope, state: State) {
  const f = state.failure!;
  const lines = [
    renderMarker(scope, state),
    "",
    `## CI failure tracker — \`${sanitizeText(scope.branch)}\` × \`${sanitizeText(scope.workflow)}\``,
    "",
    "Managed by `.github/workflows/ci-issue-tracker.yml` + `ci-issue-tracker-reconcile.yml` (Issues #368, #294).",
    "Do not edit the leading marker comment — it identifies this issue to the tracker.",
    "",
    "### Status: OPEN — unresolved workflow failure",
    "",
    "| field | value |",
    "| --- | --- |",
    `| latest failure run | ${sanitizeUrl(f.runUrl) ?? `run id ${f.runId}`} (run id ${f.runId}a${f.attempt ?? 1}) |`,
    `| failed revision | \`${sanitizeSha(f.sha) ?? "?"}\` |`,
    `| conclusion | \`${sanitizeConclusion(f.conclusion)}\` |`,
    `| first detected | ${sanitizeIso(f.firstAt) ?? "?"} (revision \`${sanitizeSha(f.firstSha) ?? "?"}\`) |`,
    `| last detected | ${sanitizeIso(f.lastAt) ?? "?"} |`,
  ];
  if (state.operationalNote) {
    lines.push("", `> ${sanitizeText(state.operationalNote, 300)}`);
  }
  lines.push(
    "",
    "#### Jobs in latest failing run",
    "",
    "| job | conclusion |",
    "| --- | --- |",
    ...jobRows(f.jobs),
    "",
    "#### Recent observed runs",
    "",
    "| run | sha | conclusion | kind | at |",
    "| --- | --- | --- | --- | --- |",
    ...historyRows(state.history),
    "",
    "#### Triage",
    "",
    `1. Open the latest failing run and inspect the failing jobs.`,
    `2. Land a fix on \`${sanitizeText(scope.branch)}\` or re-run \`${sanitizeText(scope.workflow)}\` via \`workflow_dispatch\`.`,
    `3. This issue closes automatically only when a **newer** \`${sanitizeText(scope.workflow)}\` run succeeds`,
    "   at a revision covering the failed one AND the current tracked branch tip. Old-run,",
    "   ambiguous-order, or divergent successes do not close it.",
    "",
    "#### Operational policy",
    "",
    "- `cancelled`/`skipped`/unknown conclusions are neither failure nor",
    "  success — they are recorded here as an operational note only.",
    "- The tracker never reopens manually closed issues; a failure after a",
    "  manual close opens a new issue.",
    "- While GitHub Actions itself is down the tracker cannot run — check the",
    `  last green \`${sanitizeText(scope.workflow)}\` run and re-dispatch manually after recovery.`,
    "",
  );
  return lines.join("\n");
}

// --------------------------------------------------------------- plan ----

function historyPush(state: State | HistoryEntry[] | null | undefined, entry: HistoryEntry) {
  const history = [...(Array.isArray(state) ? [] : state?.history ?? []), entry];
  return history.slice(-HISTORY_LIMIT);
}

function runHistoryEntry(kind: string, run: AnyRun, src?: string) {
  return {
    kind,
    runId: run.id,
    attempt: run.attempt,
    updatedAt: run.updatedAt ?? null,
    sha: run.sha,
    conclusion: run.conclusion,
    at: run.updatedAt,
    src: src ?? "event",
  };
}

function failureFrom(run: AnyRun, jobs: Job[] | null, firstSha?: string | null, firstAt?: string | null) {
  return {
    sha: run.sha,
    runId: run.id,
    attempt: run.attempt,
    updatedAt: run.updatedAt ?? null,
    runUrl: run.url,
    conclusion: run.conclusion,
    firstSha: firstSha ?? run.sha,
    firstAt: firstAt ?? run.updatedAt,
    lastAt: run.updatedAt,
    jobs: jobs ?? [],
  };
}

function baseState(run: AnyRun, jobs: Job[] | null, note: string | null = null) {
  return {
    latest: refOf(run),
    failure: failureFrom(run, jobs),
    history: [runHistoryEntry("failure", run)],
    operationalNote: note,
  };
}

// `plan` is pure: it receives the reconciled evidence (already merged from
// the incoming event + authoritative run history + marker states) and the
// coverage verdicts fetched by the caller, and returns the action list.
//   newest          — {kind, run, ambiguous}: newest overall evidence run
//   newestFailure   — {kind:"failure", run}: newest failure-typed evidence
//   coveringSuccess — {kind:"success", run}: newest success strictly newer
//                     than newestFailure (ordering proven, not ambiguous)
//   coverage        — compare(newestFailure.sha → coveringSuccess.sha)
//   mainCoverage    — compare(current branch head → newest.run.sha); fetched
//                     only when a close is otherwise a candidate
//   resolved        — coveringSuccess != null && coverage covers &&
//                     evidence complete: the newest failure evidence is
//                     already verified fixed
//   evidencePending — a live (non-completed) run exists in evidence: its
//                     completion is in the future, so nothing may close
//   evidenceUnknown — an unclassifiable history record exists: the list is
//                     incomplete, so neither close nor resolved-suppression
//                     is allowed
export function plan({
  canonical,
  duplicates = [],
  mergedState = null,
  newest = null,
  newestFailure = null,
  coveringSuccess = null,
  coverage = null,
  mainCoverage = null,
  jobs = null,
  evidencePending = false,
  evidenceUnknown = false,
}: {
  classified?: Classification; canonical: Managed | null; duplicates?: Managed[]; mergedState?: CurrentState | null;
  newest?: Newest | null; newestFailure?: Newest | null; coveringSuccess?: Newest | null;
  coverage?: Coverage | null; mainCoverage?: Coverage | null; jobs?: Job[] | null;
  evidencePending?: boolean; evidenceUnknown?: boolean;
}): Action[] {
  const actions: Action[] = [];
  const stored = mergedState ?? canonical?.marker?.state ?? null;
  // Coverage resolves a failure only when the evidence is complete — an
  // unclassifiable history record could hide a newer failure.
  const resolved =
    coveringSuccess != null &&
    (coverage === "identical" || coverage === "ahead") &&
    !evidenceUnknown;

  // Duplicate consolidation first: merge-state (only when a duplicate
  // actually held newer state — otherwise the decision's own update covers
  // it), then close-duplicate per extra managed issue.
  const stateChanged =
    canonical != null &&
    mergedState != null &&
    canonical.marker != null &&
    JSON.stringify(canonical.marker.state) !== JSON.stringify(mergedState);
  const dupActions = duplicates.map((d) => ({
    type: "close-duplicate" as const,
    issue: d.number,
    canonical: canonical?.number ?? null,
  }));

  const pushDecision = (decision: Action) => {
    // merge-state is skipped when the decision itself updates the canonical
    // issue — that update already carries the merged/newest state.
    const decisionUpdatesCanonical =
      decision.type === "update" && decision.issue === canonical?.number;
    if (stateChanged && !decisionUpdatesCanonical) {
      actions.push({ type: "merge-state", issue: canonical!.number, state: mergedState! });
    }
    actions.push(...dupActions, decision);
    return actions;
  };

  if (newest == null || newest.run == null) {
    return pushDecision({ type: "noop", reason: "no-evidence" });
  }

  // ------------------------------------------------- no managed issue ----
  // A new issue is opened only on UNRESOLVED failure evidence: the newest
  // failure run not covered by a strictly-newer covering success. A stale
  // failure whose successor already verified a fix never files — event
  // delivery order cannot resurrect it. Operational/ambiguous evidence
  // alone never files.
  if (canonical == null) {
    if (newestFailure != null && !resolved) {
      const note =
        newest.kind === "failure"
          ? null
          : `Latest observed run ${newest.run.id ?? "?"} (${newest.kind}${newest.run.conclusion ? `, concluded \`${sanitizeConclusion(newest.run.conclusion)}\`` : ""}); issue opened on the newest failure evidence, reconciled from run history.`;
      const state = baseState(newestFailure.run, jobs);
      if (newest.run.id != null && orderForState(newest.run, refOf(newestFailure.run)) === "newer") {
        state.latest = refOf(newest.run);
      }
      state.operationalNote = note;
      return pushDecision({ type: "create", state });
    }
    return pushDecision({
      type: "noop",
      reason:
        newest.kind === "success"
          ? "success:no-unresolved-failure"
          : newest.kind === "pending"
            ? `pending-run:${newest.run.id}`
            : newest.kind === "unknown"
              ? "unclassified-history"
              : `operational:${newest.run.conclusion ?? "null"}`,
    });
  }

  // ------------------------------------------------------------- success -
  if (newest.kind === "success") {
    if (newest.ambiguous) {
      // A success that cannot be ordered against the rest of the evidence
      // is never a recovery — record it and keep everything open.
      if (stored != null && orderForState(newest.run, stored.latest) === "newer") {
        return pushDecision({
          type: "update",
          issue: canonical.number,
          state: {
            ...stored,
            latest: refOf(newest.run),
            history: historyPush(stored, { ...runHistoryEntry("success-ambiguous", newest.run) }),
            operationalNote: `Success run ${newest.run.id} has ambiguous ordering vs recorded evidence — held open pending a verifiable recovery.`,
          },
        });
      }
      return pushDecision({ type: "noop", reason: "success-ambiguous:held" });
    }
    // Close guard — every condition is required:
    //  1. strictly newer than the newest recorded failure (never ambiguous)
    //  2. not stale/ambiguous vs the newest observed run
    //  3. compare(failed sha → success sha) covers the failed revision
    //  4. compare(current branch head → success sha) covers the CURRENT tip
    //  5. evidence is complete — no live (pending) run and no
    //     unclassifiable history record may coexist with the close
    const ordFailure = newestFailure != null
      ? compareRunOrder(newest.run, refOf(newestFailure.run))
      : "newer";
    const ordLatest = stored?.latest != null
      ? compareRunOrder(newest.run, stored.latest)
      : "newer";
    const coveredFailure = coverage === "identical" || coverage === "ahead";
    const coveredMain = mainCoverage === "identical" || mainCoverage === "ahead";
    if (
      ordFailure === "newer" &&
      (ordLatest === "newer" || ordLatest === "same") &&
      coveredFailure &&
      coveredMain &&
      !evidencePending &&
      !evidenceUnknown
    ) {
      return pushDecision({
        type: "close-recovered",
        issue: canonical.number,
        recovery: { sha: newest.run.sha, runId: newest.run.id, attempt: newest.run.attempt, runUrl: newest.run.url },
      });
    }
    const why = [];
    if (ordFailure !== "newer") why.push(`vs-failure:${ordFailure}`);
    if (ordLatest !== "newer" && ordLatest !== "same") why.push(`vs-latest:${ordLatest}`);
    if (!coveredFailure) why.push(`compare-failure:${coverage ?? "unavailable"}`);
    if (!coveredMain) why.push(`compare-main:${mainCoverage ?? "unavailable"}`);
    if (evidencePending) why.push("pending-run");
    if (evidenceUnknown) why.push("unclassified-history");
    if (ordLatest === "stale" && ordFailure !== "newer") {
      return pushDecision({ type: "noop", reason: `stale-success:${why.join(",")}` });
    }
    // Even when the success does not close, a newer failure in evidence
    // (dropped notification, merged duplicate state) is still recorded.
    const failureAlsoNewer =
      newestFailure != null && orderForState(newestFailure.run, stored?.failure) === "newer";
    const next = {
      ...stored,
      latest: refOf(newest.run),
      operationalNote: `Newest success run ${newest.run.id} did not close this issue (${why.join("; ")}) — held open.`,
    };
    if (failureAlsoNewer) {
      next.failure = failureFrom(
        newestFailure.run,
        jobs,
        stored?.failure?.firstSha,
        stored?.failure?.firstAt,
      );
      next.history = historyPush(
        historyPush(next, { ...runHistoryEntry("failure", newestFailure.run, "history") }),
        { ...runHistoryEntry("success-not-covering", newest.run) },
      );
    } else {
      next.history = historyPush(next, { ...runHistoryEntry("success-not-covering", newest.run) });
    }
    return pushDecision({ type: "update", issue: canonical.number, state: next });
  }

  // ------------------------------------------------------------- failure -
  if (newest.kind === "failure") {
    const f = newestFailure?.run ?? newest.run;
    if (orderForState(f, stored?.failure) === "newer") {
      return pushDecision({
        type: "update",
        issue: canonical.number,
        state: {
          latest: refOf(f),
          failure: failureFrom(f, jobs, stored?.failure?.firstSha, stored?.failure?.firstAt),
          history: historyPush(stored ?? {}, { ...runHistoryEntry("failure", f) }),
          operationalNote: null,
        },
      });
    }
    return pushDecision({
      type: "noop",
      reason: `stale-failure:run-${f.id}a${f.attempt}<=failure-${stored?.failure?.runId ?? "?"}a${stored?.failure?.attempt ?? 1}`,
    });
  }

  // --------------------------------------- operational/observed/pending --
  // cancelled/skipped/neutral/stale/action_required/unknown conclusions,
  // marker "observed" refs, live "pending" runs, and unclassifiable
  // "unknown" history records: never a success (no close) and never by
  // itself a reason for a new issue. A newer failure in evidence (e.g. one
  // whose notification was dropped) still updates the stored failure.
  const failureIsNewer =
    newestFailure != null && orderForState(newestFailure.run, stored?.failure) === "newer";
  const latestOrder = orderForState(newest.run, stored?.latest);
  const newestDesc =
    newest.kind === "pending"
      ? `is still in progress (status \`${sanitizeText(newest.run.status) || "non-completed"}\`) — its completion is in the future`
      : newest.kind === "unknown"
        ? "could not be classified from run-history metadata (incomplete record) — held open"
        : `concluded \`${sanitizeConclusion(newest.run.conclusion)}\` — verification pending retry; counted as neither failure nor success`;
  if (failureIsNewer || latestOrder === "newer") {
    const next = {
      ...stored,
      // An unclassifiable record may carry no run id — never let it
      // overwrite the recorded latest ref.
      latest: latestOrder === "newer" && newest.run.id != null ? refOf(newest.run) : stored?.latest,
      operationalNote: `Latest observed run ${newest.run.id ?? "?"} ${newestDesc}.`,
    };
    if (failureIsNewer) {
      next.failure = failureFrom(
        newestFailure.run,
        jobs,
        stored?.failure?.firstSha,
        stored?.failure?.firstAt,
      );
      next.history = historyPush(next, { ...runHistoryEntry("failure", newestFailure.run, "history") });
    }
    // Id-less unclassifiable records live only in the note — the marker
    // history must stay runId-valid.
    if (newest.run.id != null) {
      next.history = historyPush(next, {
        ...runHistoryEntry(newest.kind === "pending" ? "pending" : "operational", newest.run),
      });
    }
    return pushDecision({ type: "update", issue: canonical.number, state: next });
  }
  return pushDecision({ type: "noop", reason: `operational-stale:run-${newest.run.id ?? "?"}` });
}

// --------------------------------------------------------------- apply ---

async function applyActions<Attempt>(actions: Action[], scope: TrackerScope, client: TrackerClient<Attempt>) {
  const applied: Action[] = [];
  for (const a of actions) {
    if (a.type === "noop") {
      applied.push({ ...a });
      continue;
    }
    if (a.type === "close-duplicate") {
      await client.addComment(
        a.issue,
        `Superseded by #${a.canonical} — one open CI failure issue per scope. ` +
          "Newest recorded failure state was merged into the canonical issue before closing.",
      );
      await client.closeIssue(a.issue);
      applied.push({ ...a });
      continue;
    }
    if (a.type === "create") {
      const created = await client.createIssue({
        title: issueTitle(scope),
        body: renderBody(scope, a.state),
        labels: [scope.label],
      });
      applied.push({ ...a, issue: created?.number ?? null });
      continue;
    }
    if (a.type === "update" || a.type === "merge-state") {
      await client.updateIssue(a.issue, {
        title: issueTitle(scope),
        body: renderBody(scope, a.state),
      });
      applied.push({ ...a });
      continue;
    }
    if (a.type === "close-recovered") {
      await client.addComment(
        a.issue,
        [
          `Recovered: newer \`${sanitizeText(scope.workflow)}\` run ${a.recovery.runId}a${a.recovery.attempt ?? 1} succeeded at revision`,
          `\`${a.recovery.sha}\` covering the failed revision and the current branch tip.`,
          a.recovery.runUrl ? `Run: ${a.recovery.runUrl}` : null,
        ]
          .filter(Boolean)
          .join(" "),
      );
      await client.closeIssue(a.issue);
      applied.push({ ...a });
      continue;
    }
    throw new Error(`unknown action type ${(a as { type: string }).type}`);
  }
  return applied;
}

// ----------------------------------------------------------------- run ---

// Orchestrator: classify the trigger → ensure label → list managed issues →
// fetch authoritative run history and reconcile it with the event and all
// marker states → fetch only what the decision needs (jobs for failures,
// compares for coverage candidates) → apply. Every API error propagates —
// the tracker job must fail and stay diagnosable rather than swallow a
// permission or outage problem, and incomplete evidence must never produce
// a close or a silent success.
export async function run<Attempt>({ payload, client, scope: inputScope, proof, reconcile = false, dryRun = true, historyPolicy: rawHistoryPolicy }: {
  payload?: unknown; client: TrackerClient<Attempt>; scope: ScopeInput; proof: TrackerProof<Attempt>; reconcile?: boolean; dryRun?: boolean; historyPolicy?: unknown;
}): Promise<TrackerResult> {
  const scope = createTrackerScope(inputScope);
  const historyPolicy = validateTrackerHistoryPolicy(rawHistoryPolicy);
  if (!proof || typeof proof.assess !== "function" || proof.profile?.workflowFile !== scope.workflowFile)
    throw new Error("an explicit proof policy for the same workflow file is required");
  if (typeof dryRun !== "boolean" || typeof reconcile !== "boolean") throw new Error("invalid tracker mode");
  // Mode separation is explicit: reconcile mode never interprets an event
  // payload — evidence comes solely from authoritative run history plus
  // stored marker state, so a GITHUB_TOKEN-dispatched completion that fired
  // no workflow_run event is still reconciled.
  if (reconcile && payload != null) {
    throw new Error("reconcile mode does not accept an event payload");
  }
  // Event mode requires a webhook payload OBJECT — a file that parses to
  // null/scalar/array is a corrupt event path, not a legitimate skip;
  // erroring keeps a malformed payload distinguishable from a valid
  // out-of-scope event.
  if (!reconcile && (payload == null || typeof payload !== "object" || Array.isArray(payload))) {
    throw new Error("event mode requires a JSON object event payload");
  }
  const classified: Classification = reconcile ? { kind: "reconcile" } : classifyRun(payload, scope);
  const result: TrackerResult = {
    scope,
    dryRun,
    mode: reconcile ? "reconcile" : "event",
    classified,
    effective: null,
    canonical: null,
    actions: [],
    applied: [],
    mainHead: null,
  };
  if (classified.kind === "skip") {
    result.actions = [{ type: "noop", reason: classified.reason }];
    result.applied = result.actions;
    return result;
  }

  const listed = await client.listOpenIssues(scope.label);
  const managed: Managed[] = [];
  for (const issue of listed ?? []) {
    const number = sanitizeRunId(issue?.number);
    if (issue?.pull_request != null || number == null) continue;
    const marker = parseMarker(issue?.body ?? "");
    if (marker != null && scopeMatches(marker.scope, scope)) {
      managed.push({ number, marker });
    }
  }
  managed.sort((a, b) => a.number - b.number);
  const canonical = managed[0] ?? null;
  const duplicates = managed.slice(1);
  result.canonical = canonical?.number ?? null;

  // Merge marker states across duplicates BEFORE any decision — closing a
  // duplicate that holds the newest failure must never lose it.
  const mergedState = mergeMarkerStates(managed.map((m) => m.marker.state));

  // Authoritative run history for this workflow/branch — the notification
  // may be a dropped-event replay, so the truth is the run list, not the
  // incoming payload alone. Failure propagates (history is required
  // evidence, and missing evidence is fail-closed).
  const historyRaw = await client.getRunHistory({
    workflowFile: scope.workflowFile,
    branch: scope.branch,
  });
  // History is required evidence — a non-array response is an API failure,
  // and missing evidence is fail-closed (propagates; nothing is written).
  if (!Array.isArray(historyRaw)) {
    throw new Error("run history unavailable — cannot reconcile evidence");
  }
  const historyParts = historyRaw.map((r) => classifyHistoryRecord(r, scope));
  // Records whose scope/ordering cannot be proven still count as evidence
  // of an incomplete list: they never become success but they block close
  // and resolved-suppression.
  const unknownEvidence: Candidate[] = historyParts
    .filter((p) => p.disposition === "unknown")
    .map((p) => ({ kind: "unknown", run: { ...p.run, src: "history-unknown" } }));
  const admitted = historyParts.filter((p) => p.disposition === "in").map((p) => p.run);
  if (historyPolicy) {
    const byAttempt = new Map<string, FullRun>();
    for (const row of classified.run ? [...admitted, classified.run] : admitted) {
      const key = row.id + ":" + row.attempt;
      const prev = byAttempt.get(key);
      if (prev && (prev.sha !== row.sha ||
          (prev.status === "completed" && row.status === "completed" && prev.conclusion !== row.conclusion)))
        throw new Error("inconsistent CI history and event for the same attempt");
      byAttempt.set(key, row);
    }
  }
  const historyRuns = mergeRunRecords(
    [
      ...admitted,
      // The incoming run may not be listed yet (eventual consistency), or
      // the list may lag on its latest attempt — it is still authoritative
      // for itself, so it always participates in the per-id merge.
      classified.run,
    ].filter(Boolean),
    classified.run,
  );

  // Evidence: stored refs + incoming + history. A marker ref is added only
  // when the real record for that run id is absent — the authoritative
  // record carries the actual conclusion, so it always outranks the marker
  // ref for the same run.
  const toCand = (run: FullRun | undefined, src: string): Candidate | null =>
    run == null
      ? null
      : { kind: run.pending ? "pending" : kindOfConclusion(run.conclusion), run: { ...run, src } };
  // Marker refs are suppressed per (run id, attempt): the authoritative
  // record outranks the marker for the exact attempt it describes. A
  // recorded FAILURE attempt is NOT dropped when the same run id now
  // shows a newer attempt — attempts are distinct evidence, and a rerun
  // success must still be able to close its own failed attempt.
  // The `latest` observation is superseded whenever real history carries
  // the same run id at an equal-or-newer attempt.
  const latestIsCovered =
    mergedState != null &&
    historyRuns.some(
      (r) => r.id === mergedState.latest.runId && (r.attempt ?? 1) >= (mergedState.latest.attempt ?? 1),
    );
  const storedCandidates: Candidate[] = [];
  if (mergedState != null) {
    if (!latestIsCovered) {
      storedCandidates.push({
        kind: "observed",
        run: { ...mergedState.latest, id: mergedState.latest.runId, src: "marker" },
      });
    }
    {
      storedCandidates.push({
        kind: "failure",
        run: { ...mergedState.failure, id: mergedState.failure.runId, src: "marker" },
      });
    }
  }
  const evidence = [
    historyPolicy ? null : toCand(classified.run, "event"),
    ...historyRuns.map((r) => toCand(r, "history")),
    ...storedCandidates,
    ...unknownEvidence,
  ].filter((c): c is Candidate => c != null);
  const fullCiProofs = new Map<string, Verification>();
  const proofKey = (r: AnyRun) => r.id + ":" + r.attempt;
  const compared = new Map<string, Coverage>();
  const compareCoverage = async (base: string, head: string): Promise<Coverage> => {
    const key = base + ":" + head;
    if (!compared.has(key)) compared.set(key, await client.compareCommits(base, head));
    return compared.get(key)!;
  };
  const storedFailure = mergedState?.failure;
  const packedGenerations = new Set<string>();
  if (proof.profile.observedCheckoutInventory) {
    packedGenerations.add(proof.profile.observedCheckoutInventory.generation);
    for (const prior of proof.profile.priorObservedCheckoutInventories ?? []) packedGenerations.add(prior.generation);
  }
  const isPacked = (v: Verification) => v.generation !== undefined && packedGenerations.has(v.generation);
  const reflect = (c: Candidate, v: Verification) => {
    c.run.fullCiVerification = v.outcome;
    if (v.generation !== undefined) c.run.proofGeneration = v.generation;
    if (v.notRun?.length) c.run.optionalNotRunJobs = v.notRun;
    if (v.declaredNotRun?.length) c.run.declaredNotRunJobs = v.declaredNotRun;
    if (v.observedLeg != null) c.run.observedLeg = v.observedLeg;
  };
  const acceptPackedSuccess = (c: Candidate, v: Verification) => {
    if (!isPacked(v) || v.outcome !== "verified" || c.kind !== "failure") return false;
    // The original workflow result remains visible in the report. Only
    // exact current-attempt required proof may reclassify this candidate.
    c.run.rawConclusion = c.run.conclusion ?? null;
    c.run.conclusion = "success";
    c.kind = "success";
    return true;
  };
  const markUnknown = (c: Candidate) => {
    c.kind = "unknown";
    c.run.conclusion = null;
    unknownEvidence.push({ kind: "unknown", run: c.run });
  };
  const needsProof = (c: Newest | Candidate | null) => c != null && c.run.src !== "marker" &&
    ["success", "failure"].includes(c.kind) && c.run.conclusion === c.kind &&
    !fullCiProofs.has(proofKey(c.run)) &&
    !(c.kind === "failure" && storedFailure != null && storedFailure.runId === c.run.id &&
      (storedFailure.attempt ?? 1) === c.run.attempt && storedFailure.sha === c.run.sha);
  // Read-only, opt-in compatibility frontier for explicitly declared proof generations.
  if (historyPolicy) {
    const records = evidence.filter(c => c.run.src === "history").sort((a, b) => compareSortKey(b.run, a.run));
    const rawFailures = records.filter(c => c.kind === "failure");
    let latestRawFailure: Candidate | undefined = rawFailures[0];
    const coverRuns: Candidate[] = [];
    const processed = new Set<Candidate>();
    let failureBoundary: Candidate | undefined;
    let verified: Candidate | undefined;
    let inspected = 0;
    let nativeGreenFrontierRead = false;
    const assessCandidate = async (c: Candidate): Promise<Verification> => {
      const run = c.run as AnyRun & ProofRun;
      let verification: Verification;
      try {
        verification = proof.assess(run, await client.getFullCiAttempt(run));
      } catch (error) {
        if (historyPolicy.frontier === "native-failure" && error instanceof RetiredJobsEvidence)
          return { outcome: "retired-proof" };
        if (historyPolicy.frontier === "proof") return { outcome: "unknown" };
        throw error;
      }
      fullCiProofs.set(proofKey(c.run), verification);
      return verification;
    };
    const assessOrder = async (failure: Candidate, covers: Candidate[]) => {
      let unknown = false;
      for (const cover of covers) {
        if (compareRunOrder(cover.run, refOf(failure.run)) !== "newer") continue;
        try {
          const status = await compareCoverage(failure.run.sha as string, cover.run.sha as string);
          if (status === "identical" || status === "ahead") return "covered";
          if (status !== "behind" && status !== "diverged") unknown = true;
        } catch {
          unknown = true;
        }
      }
      return unknown ? "unknown" : "uncovered";
    };
    const neutral = (c: Candidate) => {
      c.kind = "operational";
      c.run.conclusion = "neutral";
    };
    for (const c of records) {
      // With observed-inventory opt-in only, read a decisive raw failure
      // before treating it as authoritative. Keep old native failures as
      // raw failures unless the explicitly selected packed policy applies.
      const maybePackedRed = historyPolicy.frontier === "native-failure" && packedGenerations.size > 0 &&
        c === latestRawFailure && needsProof(c);
      if (historyPolicy.frontier === "proof") {
        if (failureBoundary && compareRunOrder(c.run, refOf(failureBoundary.run)) === "stale") break;
        if (storedFailure && compareRunOrder(c.run, storedFailure) === "stale") break;
        if (!needsProof(c)) {
          if (c.kind === "failure") {
            processed.add(c);
            failureBoundary = c;
          }
          continue;
        }
        if (c.kind === "success" && verified && compareRunOrder(verified.run, refOf(c.run)) === "newer") continue;
      } else {
        if (!maybePackedRed && (nativeGreenFrontierRead || c.kind !== "success" ||
            (latestRawFailure && compareRunOrder(c.run, refOf(latestRawFailure.run)) !== "newer"))) continue;
      }
      if (inspected++ >= historyPolicy.budget) {
        // A bounded search for a positive proof cannot erase an already
        // admitted native negative. Do not read additional green rows.
        if (historyPolicy.frontier === "native-failure" && !maybePackedRed) break;
        result.effective = pickNewest(evidence);
        result.actions = result.applied = [{ type: "noop", reason: "full-ci-proof-budget:held" }];
        return result;
      }
      const v = await assessCandidate(c);
      processed.add(c);
      reflect(c, v);
      if (maybePackedRed && !isPacked(v)) break; // preserve the historical native-failure frontier
      const promoted = acceptPackedSuccess(c, v);
      if (promoted && maybePackedRed) latestRawFailure = rawFailures.find(row => row.kind === "failure");
      if (v.outcome === "verified" && c.kind === "success") verified ??= c;
      else if (v.outcome === "failure") {
        c.kind = "failure";
        c.run.conclusion = "failure";
        if (historyPolicy.frontier === "proof" && v.historical) {
          const coverage = await assessOrder(c, coverRuns);
          if (coverage === "covered") neutral(c);
          else if (coverage === "unknown") markUnknown(c);
        }
        if (c.kind === "failure") failureBoundary = c;
      }
      else if ((v.outcome === "unknown" && historyPolicy.frontier === "proof") ||
          (isPacked(v) && v.outcome === "unverified")) markUnknown(c);
      else {
        if (v.outcome === "legacy-cover") coverRuns.push(c);
        neutral(c);
      }
      if (historyPolicy.frontier === "native-failure" && !promoted && v.outcome !== "retired-proof") {
        if (maybePackedRed || packedGenerations.size === 0 || !needsProof(latestRawFailure ?? null)) break;
        // A newer green can be on a divergent revision. Before planning a
        // write about the earlier raw failure, inspect that decisive record;
        // read no additional green candidates beyond the original frontier.
        nativeGreenFrontierRead = true;
      }
    }
    for (const c of records) {
      if (processed.has(c)) continue;
      if (c.kind === "success" || (historyPolicy.frontier === "proof" && needsProof(c))) neutral(c);
    }
    if (historyPolicy.frontier === "native-failure" && canonical == null && coverRuns.length) {
      for (const c of rawFailures) {
        const coverage = await assessOrder(c, coverRuns);
        // Historical compatibility: missing ancestry cannot itself invent a
        // new product failure. Scope and strict ordering gated this candidate.
        // This is never close evidence and never applies to subsequent failures.
        if (coverage !== "uncovered") neutral(c);
      }
    }
  } else {
  // Inspect decisive records to a fixed point. A row disappearing after
  // classification (for example Mac-only) cannot expose an unchecked raw
  // failure to the planner. On budget exhaustion, write no issue action.
    const inspect = async (candidate: Candidate) => {
      const { id, attempt } = candidate.run;
      const key = proofKey(candidate.run);
      // needsProof only selects completed, classified success/failure runs,
      // whose branch, SHA, attempt, ID and event were checked at the boundary.
      const run = candidate.run as AnyRun & ProofRun;
      const verification = proof.assess(run, await client.getFullCiAttempt(run));
      fullCiProofs.set(key, verification);
      for (const c of evidence) {
        if (c.run.id !== id || c.run.attempt !== attempt || c.run.src === "marker") continue;
        if (isPacked(verification)) reflect(c, verification);
        else {
          c.run.fullCiVerification = verification.outcome;
          if (verification.notRun?.length) c.run.optionalNotRunJobs = verification.notRun;
        }
        if (acceptPackedSuccess(c, verification)) continue;
        if (isPacked(verification) && verification.outcome === "unverified") {
          markUnknown(c);
          continue;
        }
        if (verification.outcome === "failure") {
          c.kind = "failure";
          c.run.conclusion = "failure";
        } else if (verification.outcome !== "verified") {
          c.kind = "operational";
          c.run.conclusion = verification.outcome === "optional-not-run" ? "cancelled" : null;
        }
      }
    };
    const maxDecisions = 12;
    let settled = false;
    for (let decision = 0; decision < maxDecisions; decision++) {
      const current = pickNewest(evidence);
      if (current?.run.fullCiVerification === "contradictory-startup") {
        // Never fall through to an older failure or duplicate maintenance when the
        // decisive run's own Jobs evidence conflicts. A concrete failed step in
        // that run wins in assess(); a genuinely newer clean run supersedes it.
        result.effective = current;
        result.actions = result.applied = [{ type: "noop", reason: "contradictory-startup:held" }];
        return result;
      }
      if (needsProof(current)) {
        await inspect(current!);
        continue;
      }
      const failure = pickNewest(evidence.filter((c) => c.kind === "failure"));
      if (failure == null) {
        settled = true;
        break;
      }
      const laterSuccess = pickNewest(evidence.filter((c) => c.kind === "success" &&
        compareRunOrder(c.run, refOf(failure.run)) === "newer" &&
        !(current?.kind === "success" && current.ambiguous && c.run.id === current.run.id)));
      if (needsProof(laterSuccess)) {
        await inspect(laterSuccess!);
        continue;
      }
      if (!needsProof(failure)) {
        settled = true;
        break;
      }
      if (laterSuccess?.run.fullCiVerification === "verified" && unknownEvidence.length === 0) {
        const ancestry = await compareCoverage(failure.run.sha as string, laterSuccess.run.sha as string);
        if (ancestry === "identical" || ancestry === "ahead") {
          // The old planner only acts on the newest failure. Once that raw
          // failure is covered, older unchecked raw failures at that same
          // revision also cannot trigger. A different revision needs its
          // own comparison/proof. Keep the canonical failure for Close.
          for (const c of evidence) {
            if (needsProof(c) && c.kind === "failure" && c.run.sha === failure.run.sha &&
                ["stale", "same"].includes(compareRunOrder(c.run, refOf(failure.run)))) {
              c.kind = "observed";
            }
          }
          continue;
        }
      }
      await inspect(failure);
    }
    if (!settled) {
      result.effective = pickNewest(evidence);
      result.actions = result.applied = [{ type: "noop", reason: "full-ci-proof-budget:held" }];
      return result;
    }
  }

  // Evidence is incomplete while any live run (pending — its completion is
  // still in the future) or any unclassifiable record exists: a close
  // requires the evidence to be complete AND to show a verifiable success.
  const hasPending = evidence.some((c) => c.kind === "pending");
  const hasUnknown = unknownEvidence.length > 0;
  const newest = pickNewest(evidence);
  const newestFailure = pickNewest(evidence.filter((c) => c.kind === "failure"));
  result.effective = newest;
  if (newest?.run.proofGeneration !== undefined && packedGenerations.has(newest.run.proofGeneration) &&
      newest.run.fullCiVerification === "unverified") {
    result.actions = result.applied = [{ type: "noop", reason: "packed-ci-proof:held" }];
    return result;
  }

  // main head is diagnostic on most paths but REQUIRED evidence for a
  // close: its absence must never produce a close.
  let headError = null;
  try {
    result.mainHead = sanitizeSha((await client.getBranchHead(scope.branch))?.sha ?? null);
  } catch (e) {
    headError = e;
    result.mainHead = null;
  }

  // coveringSuccess: the newest success evidence that is STRICTLY newer
  // than the newest failure (ordering proven — "ambiguous" never counts).
  // It feeds both the close path (when it is the newest overall run) and
  // the create-suppression path (a resolved stale failure must not file).
  // When the newest overall run is an ambiguous success it is excluded —
  // an unproven success never resolves anything.
  const stored = mergedState;
  let coveringSuccess = null;
  let coverage = null;
  if (newestFailure != null) {
    coveringSuccess = pickNewest(
      evidence.filter(
        (c) =>
          c.kind === "success" &&
          c.run.fullCiVerification === "verified" &&
          compareRunOrder(c.run, refOf(newestFailure.run)) === "newer" &&
          !(newest?.kind === "success" && newest.ambiguous && c.run.id === newest.run.id),
      ),
    );
    if (coveringSuccess != null) {
      coverage = await compareCoverage(newestFailure.run.sha as string, coveringSuccess.run.sha as string);
    }
  }
  // resolved suppresses a create only when coverage is proven AND the
  // evidence is complete — an unclassifiable record could hide a newer
  // failure, so incomplete evidence falls back to recording the failure.
  const resolved =
    coveringSuccess != null &&
    (coverage === "identical" || coverage === "ahead") &&
    !hasUnknown;

  // A close is a candidate only when every ordering/coverage precondition
  // already holds; only then is the main-head compare fetched. Its absence
  // is fatal to the job — propagate rather than silently close.
  let mainCoverage = null;
  const maybeClose =
    canonical != null &&
    newest != null &&
    !newest.ambiguous &&
    !hasPending &&
    !hasUnknown &&
    newest.kind === "success" &&
    coveringSuccess != null &&
    coveringSuccess.run.id === newest.run.id &&
    (stored?.latest == null ||
      ["newer", "same"].includes(compareRunOrder(newest.run, stored.latest))) &&
    resolved;
  if (maybeClose) {
    if (headError) throw headError;
    if (result.mainHead == null) {
      throw new Error("branch head unavailable — cannot prove branch-tip coverage for close");
    }
    mainCoverage = await client.compareCommits(result.mainHead, newest.run.sha as string);
  }

  // Jobs are needed only when failure state will be written: a create on
  // unresolved failure evidence, or an update where the newest failure
  // evidence is newer than the stored one (any newest-run kind — a
  // not-covering success still merges the newer failure into the issue).
  const willWriteFailure =
    newestFailure != null &&
    (canonical == null
      ? !resolved
      : orderForState(newestFailure.run, stored?.failure) === "newer");
  let jobs: Job[] | null = null;
  if (willWriteFailure) {
    let verification = fullCiProofs.get(proofKey(newestFailure.run));
    let rawJobs: readonly Job[];
    if (historyPolicy && verification == null && newestFailure.run.src !== "marker") {
      const run = newestFailure.run as AnyRun & ProofRun;
      try {
        verification = proof.assess(run, await client.getFullCiAttempt(run));
      } catch (error) {
        if (historyPolicy.frontier === "native-failure" || !(error instanceof RetiredJobsEvidence)) throw error;
      }
    }
    if (verification && isPacked(verification) && verification.outcome !== "failure") {
      // A failure plan cannot use an interpretation it did not account for
      // in ordering/coverage. Do not let lazily read Jobs change a write
      // in place; the early proof frontier normally handles this outcome.
      result.actions = result.applied = [{ type: "noop", reason: "packed-ci-proof:late-held" }];
      return result;
    }
    if (historyPolicy) rawJobs = verification?.jobs ?? [];
    else rawJobs = verification?.jobs?.length ? verification.jobs : await client.getRunJobs(newestFailure.run.id as number, newestFailure.run.attempt as number);
    jobs = rawJobs.map((j) => ({
      // sanitize at the input boundary: these values end up both in the
      // rendered table and inside the marker JSON state.
      name: sanitizeText(j?.name),
      conclusion: sanitizeConclusion(j?.conclusion),
    }));
    for (const reason of verification?.reasons ?? []) {
      jobs.push({ name: sanitizeText(reason), conclusion: "failure" });
    }
  }

  result.actions = plan({
    classified,
    canonical,
    duplicates,
    mergedState,
    newest,
    newestFailure,
    coveringSuccess,
    coverage,
    mainCoverage,
    jobs,
    evidencePending: hasPending,
    evidenceUnknown: hasUnknown,
  });
  if (!dryRun) {
    if (result.actions.some((action) => action.type === "create")) await client.ensureLabel(scope.label, LABEL_COLOR);
    result.applied = await applyActions(result.actions, scope, client);
  }
  return result;
}

type GhFailure = Error & { stderr?: string | Buffer; status?: number; statusCode?: number };
export class RetiredJobsEvidence extends Error {}

function isHttp404(error: unknown) {
  if (!(error instanceof Error)) return false;
  const value = error as GhFailure;
  return value.status === 404 || value.statusCode === 404 ||
    (value.stderr !== undefined && /^gh: .*\(HTTP 404\)\s*$/m.test(String(value.stderr)));
}

// ------------------------------------------------------------ gh client --

// Thin `gh api` wrapper — gh CLI is preinstalled on every GitHub-hosted
// runner and authenticates via GH_TOKEN. JSONL outputs (`--paginate --jq`)
// are parsed line-wise so pagination never needs JSON-array juggling.
export function makeGhClient<Attempt>({ repo, proof, gh = "gh", execFile = execFileSync }: {
  repo?: string; proof?: TrackerProof<Attempt>; gh?: string; execFile?: GhExecFile;
} = {}): TrackerClient<Attempt> {
  assertRepo(repo);
  if (!proof || typeof proof.readAttempt !== "function") throw new Error("proof.readAttempt is required");
  function api(args: string[], maxBuffer?: number) {
    return execFile(gh, ["api", ...args], { encoding: "utf8", ...(maxBuffer !== undefined ? { maxBuffer } : {}) });
  }
  function apiJson<T>(args: string[], maxBuffer?: number): T {
    return JSON.parse(api(args, maxBuffer));
  }
  function apiJsonLines<T>(args: string[]): T[] {
    return api(args)
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((l) => JSON.parse(l));
  }
  return {
    async ensureLabel(name, color) {
      try {
        api([`repos/${repo}/labels/${encodeURIComponent(name)}`]);
        return;
      } catch {
        // missing label — create below; any other error surfaces at POST.
      }
      api([`repos/${repo}/labels`, "-f", `name=${name}`, "-f", `color=${color}`]);
    },
    async listOpenIssues(label) {
      return apiJsonLines<Issue>([
        `repos/${repo}/issues?labels=${encodeURIComponent(label)}&state=open&per_page=100`,
        "--paginate",
        "--jq",
        ".[]",
      ]);
    },
    async getRunHistory({ workflowFile, branch }) {
      // The workflow-specific endpoint's branch filter can cap the
      // result set at 1,000. Fall back to the unfiltered workflow list;
      // run() re-checks repo, workflow, branch and event before use.
      if (workflowFile !== proof.profile?.workflowFile) throw new Error("history workflow differs from proof profile");
      const endpoint = `repos/${repo}/actions/workflows/${encodeURIComponent(workflowFile)}/runs`;
      const read = (page: number, filtered: boolean) => {
        const branchFilter = filtered ? `branch=${encodeURIComponent(branch)}&` : "";
        // Even a small page of large Run records may exceed Node's default.
        // Keep a finite per-page ceiling; never parse a truncated page.
        const out = apiJson<{total_count: number; workflow_runs: RawRun[]}>([`${endpoint}?${branchFilter}per_page=${HISTORY_PAGE_SIZE}&page=${page}`], 8 * 1024 * 1024);
        if (!Number.isSafeInteger(out?.total_count) || out.total_count < 0 || !Array.isArray(out.workflow_runs)) {
          throw new Error(`run history page ${page} has invalid total_count or workflow_runs`);
        }
        return out;
      };
      let filtered = true;
      let first = read(1, filtered);
      if (first.total_count >= FILTERED_HISTORY_CAP) {
        filtered = false;
        first = read(1, filtered);
      }
      const total = first.total_count;
      if (total > MAX_HISTORY_RUNS) {
        throw new Error(`run history exceeded the safe ${MAX_HISTORY_RUNS}-run pagination limit; Issue changes held`);
      }
      const runs: RawRun[] = [];
      const seen = new Set();
      const pageCount = Math.max(1, Math.ceil(total / HISTORY_PAGE_SIZE));
      for (let page = 1; page <= pageCount; page++) {
        const current = page === 1 ? first : read(page, filtered);
        if (current.total_count !== total || current.workflow_runs.length !== Math.min(HISTORY_PAGE_SIZE, total - runs.length)) {
          throw new Error(`run history page ${page} is incomplete or changed while paginating`);
        }
        for (const row of current.workflow_runs) {
          if (sanitizeRunId(row?.id) == null || seen.has(row.id)) {
            throw new Error(`run history page ${page} has a missing or duplicate Run ID`);
          }
          seen.add(row.id);
          runs.push(row);
        }
      }
      if (pageCount > 1) {
        // Recheck the newest page so a moving head cannot silently cause
        // a missing run or a stale verdict during a multi-page scan.
        const head = read(1, filtered);
        const fingerprint = (rows: RawRun[]) => JSON.stringify(rows.map((row) => [row?.id,
          row?.updated_at, row?.run_attempt, row?.status, row?.conclusion,
          row?.head_sha, row?.head_branch, row?.head_repository?.full_name,
          row?.repository?.full_name, row?.path, row?.name, row?.event]));
        if (head.total_count !== total || fingerprint(head.workflow_runs) !== fingerprint(first.workflow_runs)) {
          throw new Error("run history head changed while paginating; Issue changes held");
        }
      }
      return runs;
    },
    async getFullCiAttempt(run) {
      return proof.readAttempt((path) => {
        if (typeof path !== "string" || !path.startsWith(`/repos/${repo}/actions/runs/`)) throw new Error("proof read escaped its configured repository");
        try {
          return apiJson([path.slice(1)]);
        } catch (error) {
          // Tag only retired Jobs resource reads. A 404 from the final Run
          // identity recheck must never be interpreted as safely retired jobs.
          const prefix = `/repos/${repo}/actions/runs/${run.id}`;
          const tail = path.slice(prefix.length);
          if (path.startsWith(prefix) && /^(?:\/attempts\/\d+)?\/jobs(?:\?|$)/.test(tail) && isHttp404(error))
            throw new RetiredJobsEvidence("CI Jobs evidence was not found", { cause: error });
          throw error;
        }
      }, repo, run);
    },
    async getRunJobs(runId, attempt) {
      if (sanitizeRunId(runId) == null || sanitizeRunId(attempt) == null) throw new Error("run ID and attempt are required");
      return apiJsonLines<Job>([
        `repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`,
        "--paginate",
        "--jq",
        ".jobs[]",
      ]);
    },
    async compareCommits(base, head) {
      const out = apiJson<{status: Coverage}>([`repos/${repo}/compare/${base}...${head}`, "--jq", "{status: .status}"]);
      const status = out?.status;
      if (!["identical", "ahead", "behind", "diverged"].includes(status)) {
        throw new Error(`compare returned unexpected status: ${status}`);
      }
      return status;
    },
    async getBranchHead(branch) {
      const out = apiJson<{commit?: {sha?: unknown}}>([`repos/${repo}/branches/${encodeURIComponent(branch)}`]);
      return { sha: out?.commit?.sha ?? null };
    },
    async createIssue({ title, body, labels }) {
      const args = [`repos/${repo}/issues`, "-f", `title=${title}`, "-f", `body=${body}`];
      for (const l of labels) args.push("-f", `labels[]=${l}`);
      return apiJson<Issue>(args);
    },
    async updateIssue(number, { title, body }) {
      return apiJson([
        `repos/${repo}/issues/${number}`,
        "-X",
        "PATCH",
        "-f",
        `title=${title}`,
        "-f",
        `body=${body}`,
      ]);
    },
    async addComment(number, body) {
      return apiJson([`repos/${repo}/issues/${number}/comments`, "-f", `body=${body}`]);
    },
    async closeIssue(number) {
      return apiJson([`repos/${repo}/issues/${number}`, "-X", "PATCH", "-f", "state=closed"]);
    },
  };
}

// ---------------------------------------------------------------- main ---

export function summaryLines(result: TrackerResult) {
  const c = result.classified;
  const e = result.effective;
  const lines = [
    `## ci-issue-tracker`,
    "",
    `- mode: \`${result.mode ?? "event"}\`${result.dryRun ? " (dry run)" : ""}`,
    `- scope: \`${result.scope.repo}\` × \`${result.scope.workflow}\` × \`${result.scope.branch}\``,
    `- trigger run: ${c.run ? `id ${c.run.id}a${c.run.attempt} · sha \`${c.run.sha}\` · conclusion \`${sanitizeConclusion(c.run.conclusion)}\` · ${c.run.url ?? "?"}` : "-"}`,
    `- classified: \`${c.kind}\`${c.reason ? ` (${c.reason})` : ""}`,
    `- newest evidence: ${e?.run ? `id ${e.run.id}a${e.run.attempt} · \`${e.kind}\`${e.ambiguous ? " (ambiguous ordering)" : ""}` : "-"}`,
    `- current branch head: \`${result.mainHead ?? "?"}\``,
    `- canonical issue: ${result.canonical != null ? `#${result.canonical}` : "none"}`,
    "",
    "| action | detail |",
    "| --- | --- |",
    ...(result.dryRun ? result.actions : result.applied).map(
      (a) =>
        `| ${a.type} | ${a.issue != null ? `#${a.issue}` : ""} ${a.reason ?? ""}${a.recovery ? `recovered at ${a.recovery.sha}` : ""} |`.trimEnd(),
    ),
    "",
  ];
  return lines.join("\n");
}


