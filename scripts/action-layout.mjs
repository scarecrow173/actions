import { readdir, readFile, lstat } from "node:fs/promises";
import { resolve } from "node:path";
import { parseDocument } from "yaml";

const slugPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const isRecord = value =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function parseActionManifest(manifest, filename) {
  const document = parseDocument(manifest, { schema: "core", uniqueKeys: true });
  if (document.errors.length || document.warnings.length) {
    const problem = document.errors[0] ?? document.warnings[0];
    throw new Error(`${filename}: invalid Action YAML: ${problem.message}`);
  }
  const data = document.toJS({ maxAliasCount: 0 });
  if (!isRecord(data) || !Object.hasOwn(data, "runs") || !isRecord(data.runs)) {
    throw new Error(`${filename}: expected a runs mapping`);
  }
  return data;
}

export function parseActionRuntime(manifest, filename) {
  const { runs } = parseActionManifest(manifest, filename);
  if (Object.hasOwn(runs, "using") && runs.using === "composite" && Array.isArray(runs.steps)) {
    return "composite";
  }
  if (Object.hasOwn(runs, "using") && runs.using === "node24" &&
      Object.hasOwn(runs, "main") && runs.main === "dist/index.mjs") {
    if (Object.hasOwn(runs, "pre") || Object.hasOwn(runs, "post"))
      throw new Error(`${filename}: pre/post entrypoints need an explicit build and distribution contract`);
    return "node24";
  }
  throw new Error(`${filename}: expected a composite Action or a Node 24 Action with runs.main set to dist/index.mjs`);
}

async function requireFile(root, path) {
  const file = await lstat(resolve(root, path)).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!file?.isFile()) throw new Error(`Missing or non-regular file: ${path}`);
}

export async function discoverNodeActions(root) {
  const publicDirs = await readdir(resolve(root, "actions"), { withFileTypes: true });
  const privateDirs = await readdir(resolve(root, "src/actions"), { withFileTypes: true });
  const actionNames = new Set();
  const actions = [];
  for (const dir of publicDirs.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    if (dir.isFile()) continue;
    if (!dir.isDirectory() || !slugPattern.test(dir.name)) {
      throw new Error(`Invalid Action directory: actions/${dir.name}`);
    }
    const slug = dir.name;
    const manifestPath = `actions/${slug}/action.yml`;
    const alternatePath = `actions/${slug}/action.yaml`;
    const alternate = await lstat(resolve(root, alternatePath)).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (alternate) throw new Error(`Use only action.yml, found ${alternatePath}`);
    await requireFile(root, manifestPath);
    const runtime = parseActionRuntime(await readFile(resolve(root, manifestPath), "utf8"), manifestPath);
    if (runtime !== "node24") continue;
    actionNames.add(slug);
    const entry = `src/actions/${slug}/index.ts`;
    await requireFile(root, entry);
    actions.push({ slug, entry, dest: `actions/${slug}/dist/index.mjs` });
  }
  for (const dir of privateDirs) {
    if (dir.isFile()) continue;
    if (!dir.isDirectory() || !actionNames.has(dir.name)) {
      throw new Error(`No matching Node Action for src/actions/${dir.name}`);
    }
  }
  return actions;
}

export function requireIsolatedSource(slug, inputs) {
  const otherAction = Object.keys(inputs).map(input => input.replaceAll("\\", "/"))
    .find(input => input.startsWith("src/actions/") && !input.startsWith(`src/actions/${slug}/`));
  if (otherAction) throw new Error(`Action ${slug} imports sibling Action source: ${otherAction}`);
}
