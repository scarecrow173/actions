import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { discoverNodeActions, parseActionRuntime, requireIsolatedSource } from "../scripts/action-layout.mjs";

const node = "name: Example\nruns:\n  using: node24\n  main: dist/index.mjs\n";
const composite = "name: Example\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      run: echo ok\n";

async function fixture(t, files) {
  const root = await mkdtemp(join(tmpdir(), "action-layout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const dir of ["actions", "src/actions"]) await mkdir(join(root, dir), { recursive: true });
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

test("rejects lifecycle entrypoints outside the single-bundle build contract", () => {
  for (const hook of ["pre", "post"])
    assert.throws(() => parseActionRuntime(node + "  " + hook + ": dist/hook.mjs\n", "extra"), /entrypoints/);
});

test("discovers an added Node Action without a central list, excluding a composite", async t => {
  const root = await fixture(t, {
    "actions/new-action/action.yml": node, "src/actions/new-action/index.ts": "",
    "actions/shell/action.yml": composite,
  });
  assert.deepEqual(await discoverNodeActions(root), [{
    slug: "new-action",
    entry: "src/actions/new-action/index.ts",
    dest: "actions/new-action/dist/index.mjs",
  }]);
});

test("rejects missing Node source", async t => {
  const root = await fixture(t, { "actions/new-action/action.yml": node });
  await assert.rejects(discoverNodeActions(root), /src\/actions\/new-action\/index\.ts/);
});

test("rejects unpaired source and duplicate metadata", async t => {
  const orphan = await fixture(t, { "src/actions/orphan/index.ts": "" });
  await assert.rejects(discoverNodeActions(orphan), /No matching Node Action/);
  const duplicate = await fixture(t, {
    "actions/duplicated/action.yml": node, "actions/duplicated/action.yaml": node,
    "src/actions/duplicated/index.ts": "",
  });
  await assert.rejects(discoverNodeActions(duplicate), /Use only action.yml/);
});

test("rejects cross-Action imports while accepting own and shared inputs", () => {
  assert.doesNotThrow(() => requireIsolatedSource("a", {
    "src/actions/a/index.ts": {}, "src/shared/proof.ts": {},
  }));
  assert.throws(() => requireIsolatedSource("a", {
    "src/actions/a/index.ts": {}, "src/actions/a-more/index.ts": {},
  }), /imports sibling Action source/);
});
