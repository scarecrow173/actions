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

An optional job must still **exist**. An allowed interruption is not an executed test. Actual failed steps, including a failed checkout proof, cannot be excused by cancellation. Undeclared extra jobs and missing expected jobs cannot attest a new successful run. A partial rerun can inherit only correlated job evidence from the same run and commit; a changing attempt is not trusted. Optional-only failure is not product success. `legacySummaryJobs` lists known retired report jobs; legacy evidence cannot close a current failure. For jobs that intentionally do not check out code, a profile may additionally specify:
```json
"jobEvidence": [
  {"job": "Read dependency metadata", "kind": "status-only"},
  {"job": "Real display", "kind": "not-run-marker", "step": "Record unavailable real display"}
]
```
These must be named mandatory jobs from `requiredJobs`; at least one mandatory checkout-guarded job must remain. A marker counts only when its uniquely named step completed successfully. The evaluator reports `declaredNotRun` separately from optional infrastructure `notRun`: neither means hardware was tested. Profiles use exact names for positive evidence; old multi-generation product policies may need their own adapters and must not silently become a successful close.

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

## Daily: one scheduler per repository

The following is a job in a default-branch workflow with a `schedule` or `workflow_dispatch` trigger. Keep the scheduler and CI as separate runs; scheduler success is **not** proof that CI passed. Substitute a full SHA and your own policy for the examples.

```yaml
concurrency:
  group: daily-ci-decision
  cancel-in-progress: false
jobs:
  decide:
    runs-on: ubuntu-latest
    permissions: { contents: read, actions: read }
    steps:
      - uses: scarecrow173/actions/actions/daily@<REVIEWED_ACTIONS_SHA>
        with:
          profile: '{"workflowFile":"quality.yml","checkoutStep":"Verify build checkout","requiredJobs":["Build","Unit tests"]}'
          dry-run: 'true'
```

The action resolves the default branch via GitHub rather than assuming its name. It validates the history for the target commit, so history for older commits does not consume its retry budget. To enable dispatch, use `actions: write` and `dry-run: 'false'`. The target workflow must declare a string `workflow_dispatch` input named `expected_sha` (override via `expected-sha-input`) and compare the supplied SHA in every proof-producing job. By default the automatic retry budget is two per commit.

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

Set `dry-run: 'false'` and `issues: write` on **one** writer implementation only after comparing plans. `allowed-events` names the monitored CI's event types, not the tracker trigger. Both control actions supply `decision` and `report-path` outputs. The JSON report is temporary on the runner; upload it explicitly if you need longer retention. No extra deployment key, PAT, or repository-to-repository token is required. For large histories the tracker switches from a branch-filtered query to an unfiltered workflow history and checks branch identity locally; above its 3,000-run bound it deliberately stops without modifying issues. Use a scoped tracker or add tested incremental coverage before adopting beyond that bound, not an unverified partial-history fallback.

## Adopt safely

Adopt read-only first: replay successful and failed runs, ambiguous ordering, optional cancellations, schema changes, partial reruns, stale/missing history and moved branch heads. Keep product jobs, OS acceptance rules, concurrency and issue ownership in the caller; do not adopt if any meaningful outcomes differ. Reverting the caller's pinned action restores its previous version.

[Maintenance and repository layout](../README.md#repository-layout)
