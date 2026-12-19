import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { sep } from "node:path";
import test from "node:test";

// GitHub discovers workflow files only directly under .github/workflows/.
// Keep examples and fixtures elsewhere so a misplaced workflow cannot silently disappear.
test("all YAML workflows are in GitHub's discoverable top-level workflow directory", async () => {
  const entries = await readdir(new URL("../.github/workflows/", import.meta.url), { recursive: true });
  const ignored = entries.filter(path => path.includes(sep) && /\.ya?ml$/.test(path));
  assert.deepEqual(ignored.sort(), [], "Move nested workflow YAML directly into .github/workflows/");
});
