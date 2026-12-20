import { readdir, readFile, lstat } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { posix, resolve } from "node:path";
import ts from "typescript";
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
    // A lifecycle hook can run the same reproducible bundle using GITHUB_STATE.
    const samePost = runs.post === runs.main && runs["post-if"] === "always()";
    if (Object.hasOwn(runs, "pre") ||
        ((Object.hasOwn(runs, "post") || Object.hasOwn(runs, "post-if")) && !samePost))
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
  const privateDirs = await readdir(resolve(root, "packages"), { withFileTypes: true });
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
    const entry = `packages/${slug}/src/index.ts`;
    await requireFile(root, entry);
    actions.push({ slug, entry, dest: `actions/${slug}/dist/index.mjs` });
  }
  for (const dir of privateDirs) {
    if (dir.isDirectory() && dir.name === "core") continue;
    if (!dir.isDirectory() || !actionNames.has(dir.name)) {
      throw new Error(`No matching Node Action for packages/${dir.name}`);
    }
  }
  return actions;
}

const coreName = "@scarecrow173/actions-core";

async function readManifest(root, slug) {
  const path = `packages/${slug}/package.json`;
  await requireFile(root, path);
  const data = JSON.parse(await readFile(resolve(root, path), "utf8"));
  const expectedName = slug === "core" ? coreName : `@scarecrow173/action-${slug}`;
  if (!isRecord(data) || data.private !== true || data.name !== expectedName) {
    throw new Error(`${path}: expected private workspace package ${expectedName}`);
  }
  const deps = data.dependencies ?? {};
  if (!isRecord(deps) || (slug === "core" && Object.keys(deps).length)) {
    throw new Error(`${path}: core must not declare runtime dependencies`);
  }
  for (const [name, version] of Object.entries(deps)) {
    if (name === coreName) {
      if (version !== "workspace:*") throw new Error(`${path}: expected explicit workspace core dependency`);
    } else if (!/^(?:@[a-z0-9_-]+\/)?[a-z0-9_][a-z0-9_.-]*$/.test(name) ||
      name.startsWith("@scarecrow173/action-") || typeof version !== "string" ||
      !version || version.startsWith("workspace:") || version.startsWith("file:") ||
      version.startsWith("link:")) throw new Error(`${path}: invalid or sibling runtime dependency ${name}`);
  }
  for (const field of ["optionalDependencies", "peerDependencies"]) {
    if (Object.hasOwn(data, field) && (!isRecord(data[field]) || Object.keys(data[field]).length)) {
      throw new Error(`${path}: unexpected ${field}`);
    }
  }
  return data;
}

export function requireWorkspaceImport(slug, source, specifier, exports, dependencies = {}) {
  if (specifier.startsWith("node:") && isBuiltin(specifier)) return;
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    const target = posix.join(posix.dirname(source), specifier);
    if (target.startsWith(`packages/${slug}/src/`) && !specifier.includes("\\")) return;
  } else if (slug !== "core") {
    const parts = specifier.split("/");
    const name = parts.slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
    if (Object.hasOwn(dependencies, name)) {
      if (name === coreName) {
        if (specifier.startsWith(coreName + "/") &&
          Object.hasOwn(exports, specifier.slice(coreName.length + 1))) return;
      } else if (parts.every(part => part && part !== ".." && part !== "." && !part.includes("\\"))) return;
    }
  }
  throw new Error(`${source}: import outside workspace package boundary: ${specifier}`);
}

function importsFrom(text, filename) {
  const file = ts.createSourceFile(filename, text, ts.ScriptTarget.Latest, true);
  const imports = new Set();
  const add = node => {
    if (!node || !ts.isStringLiteralLike(node)) {
      throw new Error(`${filename}: module specifier must be a string literal`);
    }
    imports.add(node.text);
  };
  for (const ref of [...file.referencedFiles, ...file.typeReferenceDirectives]) imports.add(ref.fileName);

  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier) add(node.moduleSpecifier);
    } else if (ts.isExternalModuleReference(node)) {
      add(node.expression);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      add(node.argument.literal);
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      ts.isIdentifier(node.expression) && node.expression.text === "require" ||
      ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === "require")) {
      add(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return imports;
}

export async function requireWorkspaceBoundaries(root, actions) {
  const core = await readManifest(root, "core");
  if (!isRecord(core.exports) || Object.keys(core.exports).length === 0) {
    throw new Error("packages/core/package.json: expected explicit core subpath exports");
  }
  const exports = Object.create(null);
  for (const [subpath, path] of Object.entries(core.exports)) {
    if (!/^\.\/[a-z][a-z0-9-]*$/.test(subpath) || typeof path !== "string" ||
      !/^\.\/src\/(?:[a-z][a-z0-9-]*\/)*[a-z][a-z0-9-]*\.ts$/.test(path)) {
      throw new Error(`packages/core/package.json: invalid source export ${subpath}`);
    }
    await requireFile(root, `packages/core/${path}`);
    exports[subpath.slice(2)] = path;
  }
  async function checkSources(slug, dir, deps) {
    for (const entry of await readdir(resolve(root, dir), { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) await checkSources(slug, path, deps);
      else if (!entry.isFile() || !path.endsWith(".ts")) {
        throw new Error(`${path}: expected a regular TypeScript source file`);
      } else {
        for (const specifier of importsFrom(await readFile(resolve(root, path), "utf8"), path)) {
          requireWorkspaceImport(slug, path, specifier, exports, deps);
        }
      }
    }
  }
  const packageDependencies = new Map();
  for (const slug of ["core", ...actions.map(action => action.slug)]) {
    const manifest = slug === "core" ? core : await readManifest(root, slug);
    const deps = manifest.dependencies ?? {};
    await checkSources(slug, `packages/${slug}/src`, deps);
    packageDependencies.set(slug, deps);
  }
  return packageDependencies;
}

export function requireIsolatedBundle(slug, { inputs, outputs }, dependencies = {}) {
  const allowsVendedDeps = Object.keys(dependencies).some(name => name !== coreName);
  for (const path of Object.keys(inputs)) {
    const input = path.replaceAll("\\", "/");
    const packageSource = input.startsWith(`packages/${slug}/src/`) ||
      (Object.hasOwn(dependencies, coreName) && input.startsWith("packages/core/src/"));
    const installed = allowsVendedDeps && (input.startsWith("node_modules/") ||
      input.startsWith(`packages/${slug}/node_modules/`));
    if (!packageSource && !installed) {
      throw new Error(`Action ${slug} bundles source outside its package and core: ${input}`);
    }
  }
  for (const output of Object.values(outputs)) {
    for (const { path } of output.imports) {
      if (!path.startsWith("node:") || !isBuiltin(path)) {
        throw new Error(`Action ${slug} bundle has an unexpected external import: ${path}`);
      }
    }
  }
}
