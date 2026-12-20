import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { discoverNodeActions, parseActionRuntime, requireIsolatedBundle, requireWorkspaceBoundaries, requireWorkspaceImport } from "../scripts/action-layout.mjs";

const node = "name: Example\nruns:\n  using: node24\n  main: dist/index.mjs\n";
const composite = "name: Example\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      run: echo ok\n";

async function fixture(t, files) {
  const root = await mkdtemp(join(tmpdir(), "action-layout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const dir of ["actions", "packages"]) await mkdir(join(root, dir), { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    const file = join(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  return root;
}

test("accepts the documented Node and Composite runtimes and CRLF", () => {
  assert.equal(parseActionRuntime(node.replaceAll("\n", "\r\n"), "a"), "node24");
  assert.equal(parseActionRuntime(composite, "b"), "composite");
});

test("accepts YAML comments, reordered keys, and quoted scalars", () => {
  assert.equal(parseActionRuntime(`# comment
'runs':
  main: "dist/index.mjs" # relative to action.yml
  using: 'node24'
name: Example
`, "reordered"), "node24");
});

test("rejects wrong entry, unsupported runtime, and duplicate keys", () => {
  for (const manifest of [
    node.replace("dist/index.mjs", "index.mjs"), node.replace("node24", "node20"),
    node + "runs:\n  using: node24\n", node + "runs: [node24]\n",
  ]) {
    assert.throws(() => parseActionRuntime(manifest, "bad"), /bad: (?:expected|invalid Action YAML)/);
  }
});

test("accepts a guaranteed post hook only through the already verified bundle", () => {
  assert.equal(parseActionRuntime(node + "  post: dist/index.mjs\n  post-if: always()\n", "post"), "node24");
  assert.throws(() => parseActionRuntime(node + "  post: dist/index.mjs\n", "post"), /entrypoints/);
});

test("rejects lifecycle entrypoints outside the single-bundle build contract", () => {
  for (const hook of ["pre", "post"])
    assert.throws(() => parseActionRuntime(node + "  " + hook + ": dist/hook.mjs\n", "extra"), /entrypoints/);
});

test("discovers an added Node Action without a central list, excluding a composite", async t => {
  const root = await fixture(t, {
    "actions/new-action/action.yml": node, "packages/new-action/src/index.ts": "",
    "actions/shell/action.yml": composite,
  });
  assert.deepEqual(await discoverNodeActions(root), [{
    slug: "new-action",
    entry: "packages/new-action/src/index.ts",
    dest: "actions/new-action/dist/index.mjs",
  }]);
});

test("rejects missing Node source", async t => {
  const root = await fixture(t, { "actions/new-action/action.yml": node });
  await assert.rejects(discoverNodeActions(root), /packages\/new-action\/src\/index\.ts/);
});

test("rejects unpaired source and duplicate metadata", async t => {
  const orphan = await fixture(t, { "packages/orphan/index.ts": "" });
  await assert.rejects(discoverNodeActions(orphan), /No matching Node Action/);
  const duplicate = await fixture(t, {
    "actions/duplicated/action.yml": node, "actions/duplicated/action.yaml": node,
    "packages/duplicated/index.ts": "",
  });
  await assert.rejects(discoverNodeActions(duplicate), /Use only action.yml/);
});

test("validates workspace edges even when the target is already in the bundle", () => {
  const deps = { "@scarecrow173/actions-core": "workspace:*" };
  const specs = { proof: "./src/proof.ts" };
  const path = "packages/example/src/deep/index.ts";
  assert.doesNotThrow(() => requireWorkspaceImport("example", path, "../engine.ts", specs, deps));
  assert.doesNotThrow(() => requireWorkspaceImport("example", path, "@scarecrow173/actions-core/proof", specs, deps));
  assert.doesNotThrow(() => requireWorkspaceImport("example", path, "node:fs", specs, deps));
  for (const spec of [
    "../../../core/src/proof.ts",
    "../../../track-ci/src/index.ts",
    "@scarecrow173/actions-core/src/proof.ts",
    "@scarecrow173/action-track-ci",
    "typescript",
  ]) {
    assert.throws(() => requireWorkspaceImport("example", path, spec, specs, deps), /outside workspace package boundary/);
  }
  assert.throws(() => requireWorkspaceImport("core", "packages/core/src/proof.ts",
    "@scarecrow173/action-example", specs), /outside workspace package boundary/);
});

test("rejects undeclared or third-party bundle source and non-builtin runtime imports", () => {
  const deps = { "@scarecrow173/actions-core": "workspace:*" };
  const inputs = { "packages/a/src/index.ts": {}, "packages/core/src/proof.ts": {} };
  assert.doesNotThrow(() => requireIsolatedBundle("a", {
    inputs, outputs: { "bundle.mjs": { imports: [{ path: "node:fs" }] } },
  }, deps));
  for (const path of ["packages/a-more/src/index.ts", "node_modules/foo/main.js"]) {
    assert.throws(() => requireIsolatedBundle("a", {
      inputs: { ...inputs, [path]: {} }, outputs: {},
    }, deps), /bundles source outside its package and core/);
  }
  assert.throws(() => requireIsolatedBundle("a", {
    inputs, outputs: { "bundle.mjs": { imports: [{ path: "foo" }] } },
  }, deps), /unexpected external import/);
});

function packageFixture(t, source, overrides = {}) {
  const core = { name: "@scarecrow173/actions-core", private: true, exports: { "./proof": "./src/proof.ts" } };
  const example = {
    name: "@scarecrow173/action-example", private: true,
    dependencies: { "@scarecrow173/actions-core": "workspace:*" },
  };
  return fixture(t, {
    "packages/core/package.json": JSON.stringify(core),
    "packages/core/src/proof.ts": "export interface X {}",
    "packages/example/package.json": JSON.stringify(example),
    "packages/example/src/index.ts": source,
    ...overrides,
  });
}

test("enforces declared dependency and type-only, re-export, and dynamic imports", async t => {
  const actions = [{ slug: "example" }];
  const good = await packageFixture(t, 'import type { X } from "@scarecrow173/actions-core/proof";');
  await requireWorkspaceBoundaries(good, actions);
  for (const source of [
    'import type { X } from "../../core/src/proof.ts";',
    'export type X = import("../../core/src/proof.ts").X;',
    'export { X } from "../../core/src/proof.ts";',
    'import("../../core/src/proof.ts");',
    '/// <reference path="../../core/src/proof.ts" />',
  ]) {
    const bad = await packageFixture(t, source);
    await assert.rejects(requireWorkspaceBoundaries(bad, actions), /outside workspace package boundary/);
  }
  const undeclared = await packageFixture(t, 'import type { X } from "@scarecrow173/actions-core/proof";', {
    "packages/example/package.json": JSON.stringify({ name: "@scarecrow173/action-example", private: true }),
  });
  await assert.rejects(requireWorkspaceBoundaries(undeclared, actions), /outside workspace package boundary/);
});

test("allows a leaf with its own declared third-party dependency and no core dependency", async t => {
  const root = await packageFixture(t, 'import "small-package/feature";', {
    "packages/example/package.json": JSON.stringify({
      name: "@scarecrow173/action-example", private: true, dependencies: { "small-package": "1.0.0" },
    }),
  });
  const deps = (await requireWorkspaceBoundaries(root, [{ slug: "example" }])).get("example");
  assert.doesNotThrow(() => requireIsolatedBundle("example", {
    inputs: { "packages/example/src/index.ts": {}, "node_modules/.pnpm/small-package@1.0.0/node_modules/small-package/main.js": {} },
    outputs: {},
  }, deps));
  assert.throws(() => requireIsolatedBundle("example", {
    inputs: { "packages/example/src/index.ts": {}, "packages/core/src/proof.ts": {} }, outputs: {},
  }, deps), /bundles source outside/);
});
