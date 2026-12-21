# Configure CI automation

## Define what passing means in the caller

Use the exact Jobs API **display names** of your matrix legs and the checkout step. This example is not tied to a language, OS, repository, or a branch named `main`.

```json
{
  "workflowFile": "quality.yml",
  "checkoutStep": "Verify build checkout",
  "requiredJobs": ["Build", "Unit tests"],
  "optionalJobs": ["Hardware smoke"],
  "optionalNotRunConclusions": ["cancelled", "abandoned"]
}
```

Move only those **exact job names** from `requiredJobs` to `optionalJobs` whose interruptions your repository accepts. The lists must not overlap. Both optional settings default to empty. The example ignores only `cancelled` and `abandoned` for “Hardware smoke”; `skipped` remains an error unless explicitly allowed. The job must still exist. Its own `failure`, `timed_out` or `startup_failure`, a concrete failed/timed-out step, and a failed earlier attempt followed only by interruptions still count as failures. A runner-startup diagnostic inside a selected cancelled/abandoned job is not by itself a test failure. Other jobs remain mandatory, regardless of OS.

A raw failure caused only by these interruptions neither opens nor recovers an issue. A raw success can recover only on independently verified required work with the usual ordering, ancestry and branch-tip checks. The interrupted jobs remain NotRun in both cases; the decision report lists them in `effective.run.optionalNotRunJobs` when the effective run was assessed. Undeclared extra jobs and missing expected jobs cannot attest a successful current run. Partial reruns must correlate to the same run and commit. `legacySummaryJobs` lists retired report jobs: without a current checkout marker they are not current proof; mixed with a current marker they are unexpected lanes.

For jobs that intentionally do not check out code, a profile may additionally specify:
```json
"jobEvidence": [
  {"job": "Read dependency metadata", "kind": "status-only"},
  {"job": "Real display", "kind": "not-run-marker", "step": "Record unavailable real display"}
]
```
These must be named mandatory jobs from `requiredJobs`; at least one mandatory checkout-guarded job must remain. A marker counts only when its uniquely named step completed successfully. The evaluator reports `declaredNotRun` separately from optional infrastructure `notRun`: neither means hardware was tested. Profiles use exact names for positive evidence. Use a generation policy only if the tracker must interpret workflows that used different Job sets or proof steps.

In each job of the caller's `quality.yml`, check out the triggering commit, then run the step with exactly the configured name:

```yaml
# quality.yml accepts workflow_dispatch with string input expected_sha.
- uses: actions/checkout@<REVIEWED_CHECKOUT_SHA>
  with:
    ref: ${{ github.sha }}
- name: Verify build checkout
  uses: scarecrow173/actions/actions/verify-checkout@<REVIEWED_ACTIONS_SHA>
  with:
    expected-sha: ${{ inputs.expected_sha }}
```

Use `expected-required: 'true'` if your contract disallows manual runs without an expected SHA. By default the expected SHA must use lowercase hex. Enable `expected-case-insensitive` only if your existing contract permits it. On Windows the checkout action needs Git Bash.

Scheduling and dispatching CI remain the responsibility of the caller repository. A successful scheduler run does not establish that the CI it triggered passed.

## Tracker: immediate and periodic entrypoints

Use separate caller workflows if you want an independent schedule and an event-driven tracker. In both, reuse the same step below, give them the same `concurrency.group` and set `cancel-in-progress: false`. Select actual completed runs in the event entry and use `schedule` or `workflow_dispatch` in the periodic/manual entry. The tracker always reconciles state from the authoritative history, not an arbitrary artifact. Keep your existing issue label and display name during migration. Use a unique CI display name per repository/branch (the marker scopes by display name, not filename). Fork or pull-request runs are not accepted as mainline evidence.

```yaml
# Event entry. In the periodic entry, replace this with schedule/workflow_dispatch.
on:
  workflow_run:
    workflows: ["Quality checks"]
    types: [completed]
    branches: [trunk]
concurrency:
  group: ci-issue-tracker-${{ github.repository }}
  cancel-in-progress: false
jobs:
  track:
    runs-on: ubuntu-latest
    permissions: { contents: read, actions: read, issues: read }
    steps:
      - uses: scarecrow173/actions/actions/track-ci@<REVIEWED_ACTIONS_SHA>
        with:
          workflow-name: Quality checks
          profile: '{"workflowFile":"quality.yml","checkoutStep":"Verify build checkout","requiredJobs":["Build","Unit tests"]}'
          dry-run: 'true'
```

Set `dry-run: 'false'` and `issues: write` on **one** writer implementation only after comparing plans. `allowed-events` names the monitored CI's event types, not the tracker trigger. The tracker supplies `decision` and `report-path` outputs. The JSON report is temporary on the runner; upload it explicitly if you need longer retention. No extra deployment key, PAT, or repository-to-repository token is required. The tracker requests 50 runs per page and uses the reported total to fetch only the remaining pages it needs; it rechecks the first page after a multi-page scan. This limits response size, not the history used for decisions. For large histories the tracker switches from a branch-filtered query to an unfiltered workflow history and checks branch identity locally; above its 3,000-run bound it deliberately stops without modifying issues. Use a scoped tracker or add tested incremental coverage before adopting beyond that bound, not an unverified partial-history fallback.

## Tracking across a workflow migration

For a simple job retirement that keeps the existing optional and legacy rules, rename the
checkout step in **every** retained lane. Set the ordinary profile to its new exact inventory and
include the old marker and only the retired lanes, for example:
```json
"priorCheckoutInventory": {
  "checkoutStep": "Verify checkout (v1)",
  "additionalRequiredJobs": ["Retired check"],
  "additionalOptionalJobs": ["Retired hardware check"]
}
```
The old marker requires the current lanes **plus** these extra lanes, with the old marker on
every checkout-guarded success. A retired lane in a new run is unexpected. On reruns the tracker
checks all attempts for conflicting generations; mixed markers cannot recover an Issue. No
history-policy input is needed: this uses the ordinary optional, legacy-summary and contradiction
rules in both inventories. It cannot be combined with `generations`.

For migrations that need custom history semantics, supply both `profile.generations` and a separate `history-policy` input. They are data from the trusted default-branch caller, not file paths or scripts. Don't read a profile from the branch or artifact being monitored. Tested profiles:

| Profile JSON (pass the contents as `profile`) | `history-policy` input | Which success can close a failure Issue? |
| --- | --- | --- |
| [Synvelis](../examples/tracker-profiles/synvelis.json) | `{"frontier":"proof"}` | Current 12-job v2 only. An older evidence/summary success can cover a strictly earlier historical failure with proven ancestry, but cannot close an open Issue. |
| [AudioLens](../examples/tracker-profiles/audio-lens.json) | `{"frontier":"native-failure"}` | Complete v1 **or** v2, including all mandatory jobs and the explicit GUI NotRun marker. The older v0 summary can cover an old failure but cannot close. |

For a new migration, copy the closest profile and change the names to match your Jobs API. Declare the exact job/step signals that distinguish each generation. A declared conflicting pair fails; the first matching era's requirements are used. Each closing generation must attest every required checkout lane and any explicit NotRun marker. `cover` records what counted as historical recovery **without** authorizing close; `coverOnly: true` also evaluates adverse native outcomes against that retired contract. Configure whether to recognize signals in the latest row per job or in all admitted attempts. On a partial rerun, all-attempt rows must still match the current run, SHA and exact attempt data. Optional-job cancellation handling belongs to the ordinary profile; it cannot be combined with generation rules.

The history policy specifies which runs need their Jobs data read. `proof` evaluates success and failure under the applicable era. `native-failure` keeps native failures adverse and probes newer raw successes. Its v0-style exception applies **only without a managed open Issue**: if comparing the historical SHAs fails, hold off creating an Issue for that older failure; do not mark it verified. Diverged history and later failures remain actionable. Neither mode uses an archived receipt to close. Both require verified newer evidence and branch-tip coverage to close, and outstanding pending or unknown evidence prevents close. The default proof budget is 12; change `budget` only if your tested policy requires it.

If the all-attempt listing contradicts the exact attempt, the tracker does not treat the missing rows as successful evidence. In particular, the native-failure strategy stops without an Issue write on malformed or inconsistent Jobs data; an HTTP 404 from a retired Jobs endpoint is not the same as an authorization error, a changed run, or a failed run-identity read.

These profiles are replay fixtures and configuration examples, not implicit defaults. Shipping them does not activate an Issue writer in either repository.

### Keep earlier observed checkout inventories

Keep the current contract in `observedCheckoutInventory`. When a workflow changes
its required steps, give the new checkout step a unique name and copy the old
contract into `priorObservedCheckoutInventories`. For example, add these fields
to the proof profile to keep verifying runs with the same job names.

```json
{
  "observedCheckoutInventory": {
    "generation": "v4", "checkoutStep": "Checkout v4",
    "requiredJobs": ["build"], "observedJob": "macOS",
    "markers": [{"job": "build", "step": "Build and test"}]
  },
  "priorObservedCheckoutInventories": [{
    "generation": "v3", "checkoutStep": "Checkout v3",
    "requiredJobs": ["build"], "observedJob": "macOS",
    "markers": [{"job": "build", "step": "Run original checks"}]
  }]
}
```

Omit the array for a single inventory. It accepts 1–250 entries and requires
the current inventory. Generation IDs and checkout names must be unique.
A checkout name cannot double as a required verification step.
The tracker checks all attempts for conflicting checkout markers and holds
Issue writes on mixed evidence. With no observed checkout it uses the existing
workflow rules. Each latest required job must pass the selected checkout and
all its listed steps. A failed workflow counts as successful only when those
checks pass and the current attempt reports a failure or timeout on the
observed job that explains the result.

## Adopt safely

Adopt read-only first: replay successful and failed runs, ambiguous ordering, optional cancellations, schema changes, partial reruns, stale/missing history and moved branch heads. Keep product jobs, OS acceptance rules, concurrency and issue ownership in the caller; do not adopt if any meaningful outcomes differ. Reverting the caller's pinned action restores its previous version.

[Maintenance and repository layout](../README.md#repository-layout)

For a single-generation profile, `"successfulJobStartupFailure": "hold"` opts into a conservative rule:
a successful effective job carrying a `startup_failure` step is contradictory. When the decisive run has this
as its only anomalous execution signal, the tracker neither files nor updates nor closes issues (including
duplicates). It waits for a later trustworthy run. A failed/timed-out step or job still counts as failure;
configured optional cancellations remain NotRun. Omit this field to keep the existing proof rules.
