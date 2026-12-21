# Reusable GitHub Actions

Independent CI components for GitHub.com. Pin each repository reference to a reviewed full commit SHA. Callers do not install npm dependencies or build the actions.

| Action | Purpose | Caller permissions |
| --- | --- | --- |
| [`verify-checkout`](actions/verify-checkout/action.yml) | Compare the actual Git HEAD with the event and optional expected SHA. Outputs `actual-sha`. | No token; the checkout step normally needs `contents: read`. |
| [`setup-ci-toolchain`](actions/setup-ci-toolchain/action.yml) | Install the declared locked tools once; optionally restore Cargo downloads. | Standard Actions cache; writes only in main Full CI verify jobs. |
| [`compiler-cache`](actions/compiler-cache/action.yml) | Start the locked sccache daemon, verify its effective mode and stop it in the Action post hook. | Job-scoped Actions cache credentials only for the daemon; no deployment or repository secret is required. |
| [`ruviform-dep-access`](actions/ruviform-dep-access/action.yml) | Verify one locked Ruviform revision and configure temporary repository access. | Public HTTPS by default. An existing deploy key is allowed only in approved main Full CI jobs. |
| [`pr-precheck`](actions/pr-precheck/action.yml) | Verify PR merge inputs, classify changed files, and warn on test growth without failing. | No token; requires both Git parents for a PR. |
| [`summarize-build-audit`](actions/summarize-build-audit/action.yml) | Report Cargo unit timings and estimated tracked Rust test/source lines. | No token; reads the checked-out workspace and writes the current step summary. |
| [`setup-gpui-linux-deps`](actions/setup-gpui-linux-deps/action.yml) | Install one supported Ubuntu dependency profile for GPUI. | No token; requires `sudo` and the Ubuntu archive configuration supplied by the runner. |
| [`track-ci`](actions/track-ci/action.yml) | Reconcile at most one open CI failure issue per repository/workflow/branch. | `contents: read`, `actions: read`, `issues: read` for dry-run; `issues: write` to update. Requires `gh` (preinstalled on GitHub-hosted Ubuntu). |

See [CI automation usage and profiles](docs/ci-automation.md) for caller examples and migration. Use trusted default-branch callers. The tracker defaults to dry-run and does not load product code, artifacts or caller scripts.

## CI toolchain and compiler cache

Call the toolchain action after an authenticated or anonymous checkout and its
commit proof, once per job. Make the tool list explicit and pass `MISE_ENV: ci`
in the caller when the tools are declared in `mise.ci.toml`.

```yaml
- uses: scarecrow173/actions/actions/setup-ci-toolchain@<full-commit-sha>
  with:
    tools: rust sccache
    cache_save: "false"
- uses: scarecrow173/actions/actions/compiler-cache@<full-commit-sha>
  with:
    mode: read-only
```

Use `restore_cargo_cache: "false"` in a Node-only job. Set `cargo_cache_suffix`
only to match an existing Cargo cache layout. Cargo restore contains registry
and git downloads, not build targets or credentials. Request `cache_save: "true"`
only in the canonical `verify` and `verify-macos` jobs of a main
`ci.yml` manual dispatch; other jobs can only restore. The standard mise cache
is scoped by runner image, OS, architecture and the root configuration/lock
files, not by tool subset. The canonical writer must install a superset of
the tools consumers want to reuse. When a caller pins `mise_version`, pass the
same version to its readers and writers. Cache restores do not replace the
mandatory locked installation step or prove that Rustup's toolchain was cached.

The compiler action exports a wrapper only after confirming the daemon mode.
It tries a local cache or runs uncached when startup is unavailable.
Do not mark the whole action `continue-on-error`: its post hook fails if
an active remote read-only cache cannot prove its effective mode and zero
successful writes. Main writer statistics are best effort. Set `disable: "true"`
to skip the cache. If adopting from an existing namespace, pass that exact
`namespace`, for example `audiolens-v1-Linux` in AudioLens.

## Ruviform dependency access

Call `ruviform-dep-access` after verifying the checkout. With the default
`verify_lockfile: "true"`, the action rejects Ruviform branch or revision
overrides in Cargo.toml and emits the one committed Cargo.lock revision as
`resolved_sha`. Cargo must still fetch and build with `--locked`; the action
does not update the lock or resolve dependencies.

An empty `deploy_key` probes the canonical public HTTPS repository without
ambient Git credentials. Pass a repository's existing read-only Ruviform
deploy key only in its approved main Full CI jobs. Never pass it to a pull
request or merge group. A configured key that fails does not fall back to
anonymous access. The deploy key and the verified GitHub host keys are
temporary files; the post hook removes them and the job-scoped Git URL rewrite.
The separate Windows virtual-endpoint workflow is not moved by this action.

## PR diff precheck

Use `pr-precheck` after checking out and verifying GitHub's tested merge
commit, including both immediate parents. Run it before tools and builds.
It compares the merge with the verified base, not the unmerged PR branch.
The JSON `changed_files` output is for callers to parse as data, not
interpolate into shell code. The `skip` allowlist is root README, CHANGELOG
and CONTRIBUTING Markdown (including locale suffixes) and prose under `docs/`
(`.md`, `.rst`, `.adoc`, excluding agent instructions). Only changes to crate
Rust sources may use `adaptive`; build scripts, manifests, fixtures and other
assets use `full`, as does crate Markdown because Rustdoc can include it.
Unknown files or unverifiable PR provenance also use `full`. Non-PR events
report `full` with no changed files. A `skip` only bypasses the build; keep
repository-specific documentation checks.

The test-size check only warns. `allow-large-tests` or a nonempty
`Test-Ratchet-Override: <reason>` line silences the warning, not the tests.
For local preflight, import the pure `analyzeDiff(files, { override })` helper
from the pinned `actions/pr-precheck/dist/index.mjs` bundle. Pass pairs of
`{ path, base?, head? }` text snapshots; an absent side means the file did not
exist. It returns signed test/source line and test-count deltas and a boolean
`warning`. It does not run Git, require credentials, or emit a workflow verdict.


## Build audit summary

Use `summarize-build-audit` at the end of the existing Linux verification job.
Keep the checked-out Git workspace at the default working directory. The
optional `timings_dir` input is a workspace-relative directory named
`cargo-timings`; it defaults to `target/cargo-timings`. The caller generates
Cargo `--timings` HTML and controls its artifact upload and retention.
The action reads no remote data, does not download tools, and does not create
or schedule a job.

The summary reports the ten crates with the largest sum of compiled unit
durations, not elapsed wall-clock time, and an estimate of tracked Rust test
and source lines. Fixture, golden, vendor, build-output and LFS-pointer data
are excluded from the estimate. Missing, malformed or out-of-scope telemetry
is explicitly unavailable and only emits a warning. Neither metric is
verification evidence or a gating threshold.

To replay the optional real-Cargo smoke test with Rust 1.100 installed:
`BUILD_AUDIT_REAL_CARGO=1 node --test test/summarize-build-audit.test.mjs`.

## GPUI on Ubuntu

```yaml
- uses: scarecrow173/actions/actions/setup-gpui-linux-deps@<full-commit-sha>
  with:
    profile: build
```

Supported profiles are `minimal-build` (Fontconfig, XCB and XKB probes), `build` (the broader X11, Wayland, font and graphics development packages; the default), and `headless` (`build` plus the software Vulkan driver and loader). Callers keep ALSA, udev, linker packages, Xvfb, window managers and fonts separate. This action uses the runner's signed Ubuntu archive configuration, rejects other distributions and unknown profiles, and does not add mirrors or set up credentials or caches.

## Repository layout

- **Public Actions**: `actions/<id>/action.yml` is the stable step entry (`scarecrow173/actions/actions/<id>@<FULL_SHA>`). Each Node Action ships its own committed `dist/index.mjs`; the shell composite keeps its script beside its manifest.
- **Workspace**: `packages/core` is a private, dependency-free library exposing only `@scarecrow173/actions-core/proof` and `/runner`. Each Node Action owns a private `packages/<id>` package with its engine, entrypoint and unit tests. The tracker depends on core with `workspace:*`; core never imports an Action, and siblings never import each other. Any external library needed by a future Action must be declared in that Action and bundled, not inherited from the root. The root owns development tools, distribution builds and integration tests, with one pnpm lockfile. Neither the shell Action nor workflow YAML is a Node package.
- **Workflows**: [`.github/workflows/check.yml`](.github/workflows/check.yml) checks this repository on manual dispatch. It is not a consumer-facing reusable workflow. Reuse an Action at `steps[*].uses` for a single step. When callers need the same complete job, expose a YAML with `on: workflow_call` **directly** in `.github/workflows/` (no subdirectories); call it from `jobs.<id>.uses`. Its default checkout targets the caller, so do not assume `./actions/…` refers to this repository.

GitHub documents [workflow reuse](https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows) and [JavaScript Action distribution](https://docs.github.com/en/actions/tutorials/create-actions/create-a-javascript-action#commit-tag-and-push-your-action). [CodeQL's nested Action](https://github.com/github/codeql-action/blob/main/upload-sarif/action.yml) and [GitHub's reusable check-dist workflow](https://github.com/actions/reusable-workflows/blob/main/.github/workflows/check-dist.yml) illustrate the two layouts.

## Add or update an Action

For a Node Action, create a private `packages/<id>` package named `@scarecrow173/action-<id>`, declare its workspace dependencies, and pair its `src/index.ts` with `actions/<id>/action.yml`, using `node24` and `main: dist/index.mjs`. The build discovers the pair without editing a central list. A post hook must run the same bundle with `post-if: always()` and an explicit lifecycle test. For a shell composite, keep its script and `using: composite` manifest together. Add an offline test using the actual packaged entrypoint. Treat the public path, inputs, outputs, defaults and caller permissions as contracts.

On Linux with Node 24, Git, and the exact pnpm version in the root `packageManager` field:

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm run build
pnpm test
# Run only a workspace package's unit tests:
pnpm --filter @scarecrow173/action-track-ci test
```

Commit changed bundles with their sources, not handwritten edits to generated files. Unit tests use Node 24's native erasable TypeScript support. Integration tests use distributed entrypoints, local Git and offline API/command fixtures. The manual maintenance workflow verifies the checked-in bundles without rewriting them or starting product CI.

The tracker and job provenance checks were adapted from [Ruviform's CI code](https://github.com/scarecrow173/ruviform/tree/05de5bafc822771cefcf24bf6d38685c8fa4ae57/ci). This repository does not grant or change a license for that source.
