// Daily CI scheduling engine. Derived from Ruviform ci/daily/decide.mjs
// (Git blob 4e8f6947ac2c213e46f04a565b02f5d1206fe231). Product policy belongs to callers.

import type { Proof, ProofJob, ProofRun } from "@scarecrow173/actions-core/proof";

export interface WorkflowRun {
  id: number;
  event?: string | null;
  status?: string | null;
  conclusion?: string | null;
  run_attempt?: number;
  head_sha?: string | null;
  head_branch?: string | null;
  head_repository?: { full_name?: string } | null;
  path?: string | null;
  html_url?: string | null;
  created_at?: string | null;
  run_started_at?: string | null;
  updated_at?: string | null;
  actor?: RunActor | null;
  triggering_actor?: RunActor | null;
}

interface RunActor { login?: string | null }
type FullCiRun = WorkflowRun & { head_sha: string; event: string };
type Decision = "skip-verified" | "suppress-in-flight" | "hold-unknown" | "budget-exhausted" | "dispatch";
type Outcome = Exclude<Decision, "dispatch"> | "history-truncated" | "main-moved" | "dry-run" |
  "dispatched-unconfirmed" | "dispatch-landed-mismatch" | "dispatch-confirmed" | "error";
type DecideOptions = {
  mainSha: string; runs?: (WorkflowRun | null)[] | null; mainRef?: string; autoActors?: string[];
  maxAutoDispatches?: number; proofs?: ReadonlyMap<number, { outcome: string }>;
};
type ListOptions = { workflow: string; branch: string; headSha: string; perPage?: number; maxPages?: number };
type Listed = { runs: WorkflowRun[]; truncated: boolean };
type DispatchOptions = { workflow: string; ref: string; inputs: Record<string, string> };
type DispatchReceipt = { id: number; url: string };
type AttemptRow = ReturnType<typeof attemptRow>;

export interface GitHubClient {
  getRefSha(ref: string): Promise<string>;
  listRuns(options: ListOptions): Promise<Listed>;
  getDispatchedRun(id: number): Promise<WorkflowRun | null>;
  getFullCiAttempt(run: ProofRun): Promise<ProofJob[]>;
  dispatch(options: DispatchOptions): Promise<DispatchReceipt | null>;
}

export interface ExecuteOptions {
  repo: string; workflow: string; mainRef: string; proof: Proof; client: GitHubClient;
  autoActors?: string[]; maxAutoDispatches?: number; maxPages?: number; maxRechecks?: number;
  confirmTimeoutMs?: number; confirmIntervalMs?: number; dryRun?: boolean;
  sleep?: (ms: number) => Promise<unknown>; now?: () => string; expectedShaInput?: string;
}

export interface DailyReport {
  schemaVersion: 1; kind: "daily-ci-decision"; repository: string | null; workflow: string;
  mainRef: string; observedShas: string[]; decisionSha: string | null; outcome: Outcome | null;
  reason: string | null; latestVerified: { headSha: string; updatedAt: string | null; url: string | null } | null;
  attemptsOnDecisionSha: AttemptRow[]; autoDispatchCount: number | null; maxAutoDispatches: number;
  unidentifiableCount?: number; historyTruncated: boolean;
  dispatch: { requestedAt: string; expectedSha: string; ref: string; receipt: DispatchReceipt | null; confirmedRun: AttemptRow | null } | null;
  warnings: string[]; generatedAt: string;
  error?: { message: string; status: number | null };
}

// Events that represent a Full CI execution of the target workflow.
// pull_request runs are excluded structurally (head_branch is the PR
// source branch, head_sha is the PR head). Unknown future events are
// allowlist-external and can never contribute a false verification.
export const FULL_CI_EVENTS = Object.freeze(["push", "workflow_dispatch", "schedule"]);
// GitHub-documented non-terminal statuses; anything else is treated as
// unknown and holds the decision rather than guessing.
export const IN_FLIGHT_STATUSES = Object.freeze(["queued", "waiting", "in_progress", "pending", "requested"]);
export const TERMINAL_STATUS = "completed";
// GitHub-documented terminal conclusions. A completed run whose
// conclusion is null or outside this set is classified "unknown" —
// holding the decision rather than dispatching on an unrecognised state.
export const KNOWN_CONCLUSIONS = Object.freeze(["success", "failure", "neutral", "cancelled", "skipped", "timed_out", "action_required", "startup_failure", "stale"]);

const SHA_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/;
const WORKFLOW_RE = /^[-A-Za-z0-9_][A-Za-z0-9_.-]*\.ya?ml$/;
const validRepo = (repo: unknown): repo is string => typeof repo === "string" && REPO_RE.test(repo) && !/\/\.{1,2}$/.test(repo);
const MAX_ATTEMPTS_IN_REPORT = 20;

class ApiError extends Error {
  readonly status: number | null;

  constructor(message: string, status: number | null = null) {
    super(message);
    this.status = status;
  }
}

// ---------------------------------------------------------------------------
// Decision core (pure)
// ---------------------------------------------------------------------------

function isFullCiRun(run: WorkflowRun | null | undefined, mainRef: string): run is FullCiRun {
  return (
    run != null &&
    typeof run === "object" &&
    run.head_branch === mainRef &&
    FULL_CI_EVENTS.includes(run.event as string) &&
    typeof run.head_sha === "string" &&
    SHA_RE.test(run.head_sha)
  );
}

// A record may only be EXCLUDED from the SHA's attempt set when some
// field positively proves it cannot be a Full CI run on that SHA:
//   valid head_sha !== sha | non-empty head_branch !== mainRef
//   | non-empty event outside FULL_CI_EVENTS.
// Anything else — {}, missing/shapeless identification fields — is
// UNIDENTIFIABLE: it cannot be proven on-target, but cannot be proven
// off-target either, so it may hide an attempt in any state.
function provenNonTarget(run: WorkflowRun | null | undefined, mainSha: string, mainRef: string) {
  if (run == null || typeof run !== "object") return false;
  if (typeof run.head_sha === "string" && SHA_RE.test(run.head_sha) && run.head_sha !== mainSha) return true;
  if (typeof run.head_branch === "string" && run.head_branch !== "" && run.head_branch !== mainRef) return true;
  if (typeof run.event === "string" && run.event !== "" && !FULL_CI_EVENTS.includes(run.event as string)) return true;
  return false;
}

// Latest-attempt recency. `created_at` never moves (original creation);
// `run_started_at` is the start of the run's LATEST attempt, so a rerun
// moves it forward even though created_at stays old (verified on the
// real API: run 41958976200 attempt 2, created 03:01 / started 03:07).
// `updated_at` is excluded from the ordering key — it also moves on
// non-attempt bookkeeping — but is used as an ambiguity probe below:
// a run with recent activity that produced no newer attempt is
// unexplained evidence and must block a success claim, not be ignored.
function attemptTime(r: WorkflowRun) {
  let best = null;
  for (const key of ["created_at", "run_started_at"] as const) {
    const t = Date.parse(r?.[key] ?? "");
    if (!Number.isNaN(t) && (best == null || t > best)) best = t;
  }
  return best; // null = unorderable
}
function activityTime(r: WorkflowRun) {
  let best = attemptTime(r);
  const t = Date.parse(r?.updated_at ?? "");
  if (!Number.isNaN(t) && (best == null || t > best)) best = t;
  return best;
}

// Newest-first ordering: latest-attempt recency desc, then run id desc
// (higher id was created later when timestamps tie). Runs with no
// parseable timestamps sort last — they are unorderable, not newest.
function newestFirst(a: WorkflowRun, b: WorkflowRun) {
  const ta = attemptTime(a);
  const tb = attemptTime(b);
  if (ta !== tb) {
    if (ta == null) return 1;
    if (tb == null) return -1;
    return tb - ta;
  }
  return (b.id ?? 0) - (a.id ?? 0);
}

function actorOf(run: WorkflowRun) {
  return run?.triggering_actor?.login ?? run?.actor?.login ?? null;
}

function isSuccess(r: WorkflowRun) {
  return r != null && r.status === TERMINAL_STATUS && r.conclusion === "success";
}

// Coarse fail-closed classification of one run's latest-attempt state.
function classifyRun(r: WorkflowRun) {
  if (r.status !== TERMINAL_STATUS) {
    return IN_FLIGHT_STATUSES.includes(r.status as string) ? "in-flight" : "unknown";
  }
  if (!KNOWN_CONCLUSIONS.includes(r.conclusion as string)) return "unknown";
  return r.conclusion === "success" ? "success" : "terminal-non-success";
}

// Retry-budget accounting (see header): automation-origin dispatches.
// actor = original initiator, triggering_actor = latest attempt's
// triggerer — a human rerun of a bot dispatch does not refund budget.
// A dispatch counts as auto unless BOTH provenance fields identify as
// non-auto actors: one side that is null/empty/malformed cannot disprove
// an automated origin (undercounting retries forever — the unsafe side).
function isAutoDispatch(run: WorkflowRun, autoActors: string[]) {
  if (run?.event !== "workflow_dispatch") return false;
  const ident = (u: RunActor | null | undefined) => (typeof u?.login === "string" && u.login !== "" ? u.login : null);
  const actor = ident(run.actor);
  const triggerer = ident(run.triggering_actor);
  if (actor != null && triggerer != null) {
    return autoActors.includes(actor) || autoActors.includes(triggerer);
  }
  return true;
}

// Evaluates the current main SHA against the run history.
//   decide({ mainSha, runs, mainRef, autoActors, maxAutoDispatches })
//   -> { decision, reason, latest, inFlight, autoDispatches, latestVerified }
// decision ∈ skip-verified | suppress-in-flight | hold-unknown |
//            budget-exhausted | dispatch
export function decide({ mainSha, runs, mainRef = "main", autoActors = ["github-actions[bot]"], maxAutoDispatches = 2, proofs = new Map() }: DecideOptions) {
  const verified = (run: WorkflowRun) => isSuccess(run) && proofs.get(run.id)?.outcome === "verified";
  const all = runs ?? [];
  const attempts = all
    .filter((r): r is FullCiRun => isFullCiRun(r, mainRef) && r.head_sha === mainSha)
    .sort(newestFirst);
  // Records that can neither be proven on-target nor proven off-target.
  // They may hide an attempt on this SHA in ANY state — in-flight,
  // success, or a consumed auto dispatch — so no verdict is safe while
  // they are present: not dispatch (could double-fire), not skip-verified
  // (an unverified attempt could hide behind a visible success).
  const unidentifiable = all.filter(
    (r) => !(isFullCiRun(r, mainRef) && r.head_sha === mainSha) && !provenNonTarget(r, mainSha, mainRef),
  );
  const latest = attempts[0] ?? null;
  const inFlight = attempts.filter((r) => classifyRun(r) === "in-flight");
  const autoDispatches = attempts.filter((r) => isAutoDispatch(r, autoActors));

  const verifiedPool = all
    .filter((r): r is FullCiRun => isFullCiRun(r, mainRef) && verified(r))
    .sort(newestFirst);
  const latestVerified = verifiedPool[0] ?? null;

  let decision: Decision;
  let reason;
  if (inFlight.length > 0) {
    // Something is still running for this SHA — never double-dispatch.
    decision = "suppress-in-flight";
    reason = `${inFlight.length} in-flight run(s) on ${mainSha.slice(0, 12)}`;
  } else if (unidentifiable.length > 0) {
    decision = "hold-unknown";
    reason = `${unidentifiable.length} history record(s) cannot be proven target or non-target — cannot certify the verification state`;
  } else if (latest != null && classifyRun(latest) === "unknown") {
    // The newest attempt reports a status or conclusion we cannot
    // classify — hold rather than guess success or dispatch a duplicate.
    decision = "hold-unknown";
    reason = `unrecognised state "${latest.status}"/"${latest.conclusion ?? "null"}" on latest run ${latest.id}`;
  } else if (latest != null && ["optional-not-run", "mac-not-run"].includes(proofs.get(latest.id)?.outcome ?? "")) {
    decision = "hold-unknown";
    reason = `run ${latest.id} has optional jobs not run but its workflow did not report success`;
  } else if (latest != null && verified(latest)) {
    // A success claim is only sound if `latest` is provably the newest
    // effective attempt on the SHA. A tied or unorderable non-success
    // run, or one with newer unexplained activity (updated_at past the
    // latest attempt start — e.g. a rerun not yet reflected in
    // run_started_at), makes the "latest" ambiguous: hold, never
    // record a false verified.
    const top = attemptTime(latest);
    const contender = attempts.find((r) => {
      if (r === latest || verified(r)) return false;
      const at = attemptTime(r);
      if (top == null || at == null || at === top) return true;
      const act = activityTime(r);
      return act != null && act > top;
    });
    if (contender != null) {
      decision = "hold-unknown";
      reason = `latest-attempt ordering ambiguous: run ${contender.id} contests success run ${latest.id}`;
    } else {
      decision = "skip-verified";
      reason = `run ${latest.id} completed success on ${mainSha.slice(0, 12)}`;
    }
  } else {
    const base = latest == null ? "no-history" : `latest:${latest.status}/${latest.conclusion ?? "null"}${isSuccess(latest) ? " (Full CI jobs unverified)" : ""}`;
    if (autoDispatches.length >= maxAutoDispatches) {
      decision = "budget-exhausted";
      reason = `${base}; ${autoDispatches.length} auto dispatches >= limit ${maxAutoDispatches}`;
    } else {
      decision = "dispatch";
      reason = `${base}; auto dispatches ${autoDispatches.length}/${maxAutoDispatches}`;
    }
  }

  return { decision, reason, attempts, latest, inFlight, autoDispatches, latestVerified, unidentifiable };
}

// ---------------------------------------------------------------------------
// GitHub API client + fixture client
// ---------------------------------------------------------------------------

export function createGitHubClient({ token, repo, proof, fetchImpl = fetch }: {
  token: string; repo: string; proof: Pick<Proof, "readAttempt">; fetchImpl?: typeof fetch;
}): GitHubClient {
  if (!validRepo(repo) || !token || /[\r\n]/.test(token)) {
    throw new TypeError("repository and token are required");
  }
  if (typeof proof?.readAttempt !== "function") throw new TypeError("proof reader is required");
  const safeRepo = repo.split("/").map(encodeURIComponent).join("/");
  const base = "https://api.github.com";
  async function request(method: "GET" | "POST", path: string, body?: unknown, { tolerateInvalidBody = false } = {}): Promise<unknown> {
    let res;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method,
        redirect: "error",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "shared-ci-daily",
          ...(body == null ? {} : { "Content-Type": "application/json" }),
        },
        body: body == null ? undefined : JSON.stringify(body),
      });
    } catch (e) {
      throw new ApiError(`github api ${method} ${path} request failed`);
    }
    const text = await res.text();
    if (!res.ok) {
      throw new ApiError(`github api ${method} ${path} -> ${res.status}`, res.status);
    }
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      if (tolerateInvalidBody) return null;
      throw new ApiError(`github api ${method} ${path} invalid JSON`);
    }
  }

  const client: GitHubClient = {
    // heads/<mainRef> must resolve to a commit sha — validate before use.
    async getRefSha(ref) {
      if (typeof ref !== "string" || ref.split("/").some((part) => part === "" || part === "." || part === "..")) {
        throw new TypeError("valid target branch is required");
      }
      const data = await request("GET", `/repos/${safeRepo}/git/ref/heads/${ref.split("/").map(encodeURIComponent).join("/")}`) as { object?: { sha?: unknown } | null } | null;
      const sha = data?.object?.sha;
      if (typeof sha !== "string" || !SHA_RE.test(sha)) {
        throw new ApiError(`ref heads/${ref} did not resolve to a commit sha`);
      }
      return sha;
    },
    // GitHub caps each filtered search at 1,000 rows. Filter by the exact
    // target SHA, not just the branch, so normal repository history does
    // not exhaust that search limit. Recheck server-side filtering and
    // page cardinality locally before relying on absence.
    async listRuns({ workflow, branch, headSha, perPage = 100, maxPages = 10 }) {
      if (!WORKFLOW_RE.test(workflow ?? "") || !SHA_RE.test(headSha ?? "") ||
          !Number.isSafeInteger(perPage) || perPage < 1 || perPage > 100 ||
          !Number.isSafeInteger(maxPages) || maxPages < 1) {
        throw new TypeError("valid workflow, exact SHA and page bounds are required");
      }
      const all: WorkflowRun[] = [], seen = new Set<number>();
      let total = null;
      for (let page = 1; page <= maxPages; page++) {
        const query = new URLSearchParams({ branch, head_sha: headSha, per_page: String(perPage), page: String(page) });
        const data = await request("GET", `/repos/${safeRepo}/actions/workflows/${encodeURIComponent(workflow)}/runs?${query}`) as { workflow_runs?: WorkflowRun[]; total_count: number } | null;
        if (!Array.isArray(data?.workflow_runs)) throw new ApiError(`runs list page ${page} malformed: missing workflow_runs array`);
        if (!Number.isSafeInteger(data.total_count) || data.total_count < 0 ||
            (total !== null && total !== data.total_count)) {
          throw new ApiError(`runs list page ${page} malformed: invalid or changed total_count`);
        }
        total = data.total_count;
        const rows = data.workflow_runs;
        const visible = Math.min(total, 1000);
        if (rows.length !== Math.min(perPage, Math.max(0, visible - all.length))) {
          throw new ApiError(`runs list page ${page} malformed: incomplete page`);
        }
        for (const row of rows) {
          if (row == null || typeof row !== "object" || !Number.isSafeInteger(row.id) || row.id < 1 ||
              seen.has(row.id) || row.head_sha !== headSha || row.head_branch !== branch ||
              typeof row.event !== "string" || row.event.length === 0 || typeof row.status !== "string") {
            throw new ApiError(`runs list page ${page} malformed: duplicate or out-of-scope run`);
          }
          seen.add(row.id);
        }
        all.push(...rows);
        if (all.length === visible) return { runs: all, truncated: total >= 1000 };
      }
      return { runs: all, truncated: true };
    },
    async getDispatchedRun(id) {
      if (!Number.isSafeInteger(id) || id < 1) throw new TypeError("valid dispatch receipt ID is required");
      try {
        return await request("GET", `/repos/${safeRepo}/actions/runs/${id}`) as WorkflowRun | null;
      } catch (e) {
        if ((e as { status?: number }).status === 404) return null; // POST may be visible before the run API
        throw e;
      }
    },
    async getFullCiAttempt(run) {
      if (!Number.isSafeInteger(run?.id) || run.id < 1 || !Number.isSafeInteger(run.attempt) || run.attempt < 1) {
        throw new TypeError("valid run and attempt are required");
      }
      return proof.readAttempt((path) => {
        const runPath = `/repos/${safeRepo}/actions/runs/${run.id}`;
        if (path === runPath) return request("GET", path);
        const [pathname, query, extra] = path.split("?");
        const attemptsPath = `${runPath}/attempts/${run.attempt}/jobs`;
        const allJobsPath = `${runPath}/jobs`;
        const params = new URLSearchParams(query);
        const expected = pathname === allJobsPath ? ["filter", "per_page", "page"] : ["per_page", "page"];
        if (!query || extra !== undefined || (pathname !== attemptsPath && pathname !== allJobsPath) ||
            params.size !== expected.length || expected.some((key) => params.getAll(key).length !== 1) ||
            !/^[1-9]\d*$/.test(params.get("per_page") ?? "") || !/^[1-9]\d*$/.test(params.get("page") ?? "") ||
            (pathname === allJobsPath && params.get("filter") !== "all")) {
          throw new ApiError("unexpected run or Jobs API path");
        }
        return request("GET", `${pathname}?${params}`);
      }, safeRepo, run);
    },
    // 2022-11-28 supports explicit run details. Never retry a possibly
    // accepted POST just because it returned no usable receipt.
    async dispatch({ workflow, ref, inputs }) {
      if (!WORKFLOW_RE.test(workflow ?? "")) throw new TypeError("valid workflow filename is required");
      const data = await request("POST", `/repos/${safeRepo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`,
        { ref, inputs, return_run_details: true }, { tolerateInvalidBody: true }) as {workflow_run_id: number; run_url?: string; html_url?: string} | null;
      const id = data?.workflow_run_id;
      if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 || data?.run_url !== `${base}/repos/${safeRepo}/actions/runs/${id}` ||
          data.html_url !== `https://github.com/${safeRepo}/actions/runs/${id}`) return null;
      return { id, url: data.html_url };
    },
  };
  return client;
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

function runUrl(r: WorkflowRun) {
  const u = `https://github.com/${r.head_repository?.full_name}/actions/runs/${r.id}`;
  return r.html_url === u && /^https:\/\/github\.com\/[-\w.]+\/[-\w.]+\/actions\/runs\/[1-9]\d*$/.test(u) ? u : null;
}

function attemptRow(r: WorkflowRun) {
  return {
    id: r.id ?? null,
    event: r.event ?? null,
    status: r.status ?? null,
    conclusion: r.conclusion ?? null,
    runAttempt: r.run_attempt ?? null,
    headSha: r.head_sha ?? null,
    createdAt: r.created_at ?? null,
    actor: actorOf(r),
    url: runUrl(r),
  };
}

// Executes the full scheduler decision flow and returns the outcome plus
// the report object. Never throws for expected conditions — API/fixture
// failures become the `error` outcome.
export async function execute(options: ExecuteOptions) {
  const cfg = {
    autoActors: ["github-actions[bot]"], maxAutoDispatches: 2, maxPages: 10, maxRechecks: 2,
    confirmTimeoutMs: 120_000, confirmIntervalMs: 15_000, dryRun: true,
    sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => new Date().toISOString(), expectedShaInput: "expected_sha", ...options,
  };
  if (typeof cfg.dryRun !== "boolean" ||
      !validRepo(cfg.repo) ||
      !WORKFLOW_RE.test(cfg.workflow ?? "") ||
      !/^[A-Za-z0-9_-]+$/.test(cfg.expectedShaInput) ||
      typeof cfg.mainRef !== "string" || !/^[A-Za-z0-9_./-]+$/.test(cfg.mainRef) ||
      cfg.mainRef.split("/").some((part) => part === "" || part === "." || part === "..") ||
      typeof cfg.proof?.assess !== "function" ||
      cfg.proof.profile?.workflowFile !== cfg.workflow ||
      !([ "maxAutoDispatches", "maxPages", "maxRechecks", "confirmTimeoutMs", "confirmIntervalMs" ] as const)
        .every((key) => Number.isSafeInteger(cfg[key]) && cfg[key] >= 0) ||
      cfg.maxPages < 1 || cfg.confirmIntervalMs < 1 ||
      !Array.isArray(cfg.autoActors) || cfg.autoActors.some((actor) => typeof actor !== "string" || actor === "")) {
    throw new TypeError("invalid daily CI configuration");
  }
  const warnings: string[] = [];
  const report: DailyReport = {
    schemaVersion: 1,
    kind: "daily-ci-decision",
    repository: cfg.repo ?? null,
    workflow: cfg.workflow,
    mainRef: cfg.mainRef,
    observedShas: [],
    decisionSha: null,
    outcome: null,
    reason: null,
    latestVerified: null,
    attemptsOnDecisionSha: [],
    autoDispatchCount: null,
    maxAutoDispatches: cfg.maxAutoDispatches,
    historyTruncated: false,
    dispatch: null,
    warnings,
    generatedAt: cfg.now(),
  };
  const done = (outcome: Outcome, reason: string, extra = {}) => {
    report.outcome = outcome;
    report.reason = reason;
    return { outcome, exitCode: 0, report, warnings, ...extra };
  };

  const decideObserved = async (sha: string, listed: Listed) => {
    const proofs = new Map<number, ReturnType<Proof["assess"]>>();
    const input = { mainSha: sha, runs: listed.runs, mainRef: cfg.mainRef, autoActors: cfg.autoActors, maxAutoDispatches: cfg.maxAutoDispatches, proofs };
    const d = decide(input);
    const latest = d.latest;
    if (!listed.truncated && d.inFlight.length === 0 && d.unidentifiable.length === 0 &&
        latest?.status === "completed" && (latest.conclusion === "success" || latest.conclusion === "failure")) {
      const run = { id: latest.id, sha, attempt: latest.run_attempt, conclusion: latest.conclusion, branch: cfg.mainRef, event: latest.event };
      if (latest.head_repository?.full_name !== cfg.repo || latest.path?.split("@")[0] !== `.github/workflows/${cfg.workflow}`) {
        throw new ApiError("latest Full CI run has no trusted repository/workflow identity");
      }
      if (!Number.isSafeInteger(run.id) || run.id < 1 || typeof run.attempt !== "number" || !Number.isSafeInteger(run.attempt) || run.attempt < 1) {
        throw new ApiError("latest Full CI run has no trusted run/attempt identity");
      }
      const identity: ProofRun = { ...run, attempt: run.attempt };
      proofs.set(run.id, cfg.proof.assess(identity, await cfg.client.getFullCiAttempt(identity)));
      return decide(input);
    }
    return d;
  };

  try {
    let sha = await cfg.client.getRefSha(cfg.mainRef);
    report.observedShas.push(sha);
    let listed = await cfg.client.listRuns({ workflow: cfg.workflow, branch: cfg.mainRef, headSha: sha, maxPages: cfg.maxPages });
    let d = await decideObserved(sha, listed);

    const recordDecision = () => {
      report.decisionSha = sha;
      if (d.latestVerified != null) {
        report.latestVerified = {
          headSha: d.latestVerified.head_sha,
          updatedAt: d.latestVerified.updated_at ?? null,
          url: runUrl(d.latestVerified),
        };
      }
      report.attemptsOnDecisionSha = (d.attempts ?? []).slice(0, MAX_ATTEMPTS_IN_REPORT).map(attemptRow);
      report.autoDispatchCount = d.autoDispatches.length;
      report.unidentifiableCount = (d.unidentifiable ?? []).length;
    };
    // Truncated history is fail-closed on BOTH sides: unseen older pages
    // could hide auto dispatches (retry-budget undercount) or a rerun on
    // this SHA whose recent activity would contest a success claim. No
    // outcome that asserts "verified" or fires a dispatch is safe on
    // incomplete data — hold, warn, and let ops increase the history page limit.
    const truncatedHold = () => {
      report.historyTruncated = true;
      recordDecision();
      warnings.push(`run history truncated at ${cfg.maxPages} page(s); cannot certify the verification state — increase the history page limit or re-run manually`);
      return done("history-truncated", `run history truncated at ${cfg.maxPages} page(s); held underlying decision "${d.decision}"`);
    };
    report.historyTruncated = listed.truncated;
    if (listed.truncated) return truncatedHold();

    // Re-check the ref right before dispatching so a moving main never
    // gets a run stamped with a stale expected_sha. Bounded: if main keeps
    // moving we defer to the next run instead of chasing it.
    let rechecks = 0;
    while (d.decision === "dispatch") {
      const current = await cfg.client.getRefSha(cfg.mainRef);
      if (current === sha) break;
      if (report.observedShas[report.observedShas.length - 1] !== current) report.observedShas.push(current);
      if (++rechecks > cfg.maxRechecks) {
        warnings.push(`target branch moved ${rechecks} time(s) during decision; deferring to next run`);
        return done("main-moved", `target branch moved past ${sha.slice(0, 12)} during decision`);
      }
      sha = current;
      listed = await cfg.client.listRuns({ workflow: cfg.workflow, branch: cfg.mainRef, headSha: sha, maxPages: cfg.maxPages });
      d = await decideObserved(sha, listed);
      if (listed.truncated) return truncatedHold();
    }

    recordDecision();
    if (d.decision !== "dispatch") {
      if (d.decision === "budget-exhausted" || d.decision === "hold-unknown") warnings.push(d.reason);
      return done(d.decision, d.reason);
    }
    if (cfg.dryRun) {
      return done("dry-run", `would dispatch ${cfg.workflow} on ${cfg.mainRef} with ${cfg.expectedShaInput}=${sha} (${d.reason})`);
    }

    const requestedAt = cfg.now();
    const receipt = await cfg.client.dispatch({
      workflow: cfg.workflow, ref: cfg.mainRef, inputs: { [cfg.expectedShaInput]: sha },
    });
    report.dispatch = { requestedAt, expectedSha: sha, ref: cfg.mainRef, receipt: null, confirmedRun: null };
    if (receipt == null || !Number.isSafeInteger(receipt.id) || receipt.id < 1 ||
        receipt.url !== `https://github.com/${cfg.repo}/actions/runs/${receipt.id}` ||
        (listed.runs ?? []).some((r) => r.id === receipt.id)) {
      warnings.push("dispatch accepted without a usable new run receipt; no second POST was made");
      return done("dispatched-unconfirmed", "dispatch accepted; no trustworthy run receipt");
    }
    report.dispatch.receipt = { id: receipt.id, url: receipt.url };

    const maxPolls = Math.max(1, Math.ceil(cfg.confirmTimeoutMs / cfg.confirmIntervalMs));
    let confirmed: FullCiRun | null = null;
    for (let poll = 0; poll < maxPolls && confirmed == null; poll++) {
      await cfg.sleep(cfg.confirmIntervalMs);
      const run = await cfg.client.getDispatchedRun(receipt.id);
      if (run == null) continue;
      if (run.id !== receipt.id || !isFullCiRun(run, cfg.mainRef) || run.event !== "workflow_dispatch" ||
          run.head_repository?.full_name !== cfg.repo || run.path?.split("@")[0] !== `.github/workflows/${cfg.workflow}` ||
          runUrl(run) !== receipt.url) {
        warnings.push("dispatch receipt could not be matched to the target workflow and branch");
        return done("dispatched-unconfirmed", "dispatch receipt did not match the run API");
      }
      confirmed = run;
    }

    if (confirmed == null) {
      warnings.push(`dispatch accepted but the receipt's run was not readable within ${cfg.confirmTimeoutMs}ms`);
      return done("dispatched-unconfirmed", "dispatch run not yet readable");
    }
    report.dispatch.confirmedRun = attemptRow(confirmed);
    if (confirmed.head_sha !== sha) {
      warnings.push(
        `dispatched run ${confirmed.id} landed on ${confirmed.head_sha} not ${sha}; the per-lane expected_sha check prevents verification — the expected SHA is NOT verified`,
      );
      return done(
        "dispatch-landed-mismatch",
        `dispatched run landed on ${confirmed.head_sha.slice(0, 12)} != expected ${sha.slice(0, 12)}`,
      );
    }
    return done("dispatch-confirmed", `dispatched run ${confirmed.id} on ${sha.slice(0, 12)}`);
  } catch (e) {
    report.outcome = "error";
    const error = e as { message: string; status?: number };
    report.reason = error.message;
    report.error = { message: error.message, status: error.status ?? null };
    return { outcome: "error", exitCode: 1, report, warnings };
  }
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

function fmtSha(sha: string | null | undefined) {
  return sha == null ? "-" : `\`${sha.slice(0, 12)}\``;
}

export function markdownSummary(report: DailyReport) {
  const safe = (value: unknown) => String(value ?? "-").replace(/[\u0000-\u001f\u007f]/g, " ")
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll("\x60", "&#96;").replaceAll("|", "&#124;");
  const lines = [
    `## daily-ci outcome: ${report.outcome}`,
    "",
    `- reason: \`${safe(report.reason)}\``,
  ];
  lines.push(
    `- decision sha: ${fmtSha(report.decisionSha)}  observed: ${report.observedShas.map((s) => `\`${s.slice(0, 12)}\``).join(", ") || "-"}`,
    `- latest verified: ${fmtSha(report.latestVerified?.headSha)} @ ${safe(report.latestVerified?.updatedAt)}${report.latestVerified?.url ? `  (${report.latestVerified.url})` : ""}`,
    `- auto dispatches on decision sha: ${report.autoDispatchCount ?? "-"} / ${report.maxAutoDispatches}`,
  );
  lines.push(`- history truncated: ${report.historyTruncated}`);
  if (report.dispatch != null) {
    const c = report.dispatch.confirmedRun;
    const expected = report.dispatch.expectedSha;
    lines.push(
      `- dispatch: expected ${fmtSha(expected)} on \`${report.dispatch.ref}\` @ ${report.dispatch.requestedAt}`,
      c == null
        ? report.dispatch.receipt == null
          ? `- confirmed run: not available`
          : `- dispatch receipt: [${report.dispatch.receipt.id}](${report.dispatch.receipt.url}) (not yet confirmed)`
        : `- confirmed run: ${c.url ? `[${c.id}](${c.url})` : c.id}  landed ${fmtSha(c.headSha)}  status \`${safe(c.status)}\`/\`${safe(c.conclusion)}\`  attempt ${c.runAttempt ?? "-"}`,
    );
  }
  const attempts = report.attemptsOnDecisionSha ?? [];
  if (attempts.length > 0) {
    lines.push(
      "",
      "| run | event | status | conclusion | attempt | created_at | actor | url |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
      ...attempts.map((r) => `| ${r.id ?? "-"} | ${safe(r.event)} | ${safe(r.status)} | ${safe(r.conclusion)} | ${r.runAttempt ?? "-"} | ${safe(r.createdAt)} | ${safe(r.actor)} | ${r.url ?? "-"} |`),
    );
  }
  if (report.warnings.length > 0) {
    lines.push("", "### warnings", "", ...report.warnings.map((w) => `- ${safe(w)}`));
  }
  lines.push("");
  return lines.join("\n");
}
