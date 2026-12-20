import { execFileSync } from "node:child_process";
import { appendFileSync, closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { devNull } from "node:os";

const mib = 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const mayIgnore = /(?:^|\/)(?:fixtures?|goldens?|target|vendor)(?:\/|$)/;
const wholeTest = /(?:^|\/)tests\/|(?:^|\/)(?:tests|[^/]+_test)\.rs$/;
const lfsPointer = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\r?\n/;
const asciiOrder = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export function cargoTopTen(html: string): [string, number][] {
  // Rust 1.100 stable Cargo emits JSON data. Never evaluate the HTML or JS.
  const marker = /^const UNIT_DATA = (?=\[)/gm;
  const first = marker.exec(html);
  if (!first || marker.exec(html)) throw new Error("Cargo timing units absent or duplicated.");
  const start = first.index + first[0].length;
  const end = html.indexOf("\n];", start);
  if (end < start || end - start > 20 * mib) throw new Error("Cargo timing unit bounds invalid.");
  const data: unknown = JSON.parse(html.slice(start, end + 2));
  if (!Array.isArray(data) || !data.length) throw new Error("No Cargo timing records.");
  const byCrate = new Map<string, number>();
  for (const row of data) {
    if (typeof row?.name !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(row.name) ||
        typeof row.version !== "string" || !/^[a-zA-Z0-9.+_-]{1,128}$/.test(row.version) ||
        !Number.isFinite(row.duration) || row.duration < 0) throw new Error("Invalid Cargo timing unit.");
    const key = row.name + "@" + row.version;
    const duration = (byCrate.get(key) ?? 0) + row.duration;
    if (!Number.isFinite(duration)) throw new Error("Invalid aggregate Cargo duration.");
    byCrate.set(key, duration);
  }
  return [...byCrate].sort(([a, timeA], [b, timeB]) => timeB - timeA || asciiOrder(a, b)).slice(0, 10);
}

export function rustLines(path: string, text: string): { test: number; body: number } {
  if (!path.endsWith(".rs") || mayIgnore.test(path) || lfsPointer.test(text) || !text) return { test: 0, body: 0 };
  const newline: number[] = [];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) newline.push(i);
  const total = newline.length + Number(!text.endsWith("\n"));
  if (wholeTest.test(path)) return { test: total, body: 0 };
  // This is an estimate, not a Rust parser. Mask common comments/strings and
  // count the body of test-marked items without double-counting nested tests.
  const masked = text.replace(/(?:br|cr|r)(#{0,24})"[\s\S]*?"\1|"(?:\\.|[^"\\])*"|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,
    value => value.replace(/[^\r\n]/g, " "));
  const lineAt = (offset: number) => {
    let lo = 0, hi = newline.length;
    while (lo < hi) {
      const m = (lo + hi) >>> 1;
      if (newline[m] < offset) lo = m + 1;
      else hi = m;
    }
    return lo + 1;
  };
  let test = 0;
  let pastEnd = 0;
  for (const match of masked.matchAll(/#\s*\[\s*(?:cfg\s*\(\s*test\s*\)|test)\s*\]/g)) {
    const first = match.index;
    if (first < pastEnd) continue;
    let end = first + match[0].length;
    let brace = 0, nested = 0;
    let started = false;
    for (; end < masked.length; end++) {
      const ch = masked[end];
      if (ch === "(" || ch === "[") nested++;
      else if (ch === ")" || ch === "]") nested--;
      else if (!nested && ch === "{") { brace++; started = true; }
      else if (!nested && ch === "}" && started && --brace === 0) break;
      else if (!nested && ch === ";" && !started) break;
    }
    const alreadyCountedThrough = pastEnd ? lineAt(pastEnd - 1) : 0;
    test += Math.max(0, Math.min(total, lineAt(end)) - Math.max(alreadyCountedThrough + 1, lineAt(first)) + 1);
    pastEnd = end + 1;
  }
  return { test, body: total - test };
}

function safeRelative(path: string) {
  return path.length > 0 && path.length <= 4096 && !isAbsolute(path) && !/[\x00-\x1f\x7f\\:]/.test(path) &&
    path.split("/").every(segment => segment && ![".", "..", ".git"].includes(segment.toLowerCase()));
}

function verifiedPath(root: string, path: string) {
  if (!safeRelative(path)) throw new Error("Input path outside the audit scope.");
  const absolute = join(root, path);
  // Unlike checks on the final component alone, equality also rejects an
  // ancestor symlink. The workspace itself was resolved separately.
  if (realpathSync(absolute) !== absolute) throw new Error("Audit path is not a local regular input.");
  return absolute;
}

function textFile(root: string, relative: string, budget: number): { text: string; size: number } {
  const path = verifiedPath(root, relative);
  if (!lstatSync(path).isFile()) throw new Error("Audit input is not a regular file.");
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > budget) throw new Error("Audit input exceeds its size bound.");
    const data = Buffer.alloc(stat.size + 1);
    let count = 0;
    while (count < data.length) {
      const n = readSync(fd, data, count, data.length - count, count);
      if (!n) break;
      count += n;
    }
    if (count !== stat.size) throw new Error("Audit input changed size while reading.");
    return { text: utf8.decode(data.subarray(0, count)), size: count };
  } finally {
    closeSync(fd);
  }
}

function trackedRust(root: string) {
  const keys = new Set(["PATH", "HOME", "LANG", "SYSTEMROOT", "WINDIR", "PATHEXT", "TMP", "TEMP", "TMPDIR"]);
  const child = Object.fromEntries(Object.entries(process.env).filter(([key]) => keys.has(key.toUpperCase())));
  const bytes = execFileSync("git", ["ls-files", "--cached", "--deduplicate", "-z", "--", "*.rs"], {
    env: { ...child, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
    cwd: root, timeout: 5_000, maxBuffer: 8 * mib, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
  const names = utf8.decode(bytes).split("\0");
  if (names.pop() !== "" || names.length > 12_000) throw new Error("Unsupported Git source inventory.");
  let read = 0;
  const deadline = Date.now() + 12_000;
  const result = { test: 0, body: 0 };
  for (const path of names) {
    if (Date.now() >= deadline) throw new Error("Rust audit time budget exceeded.");
    if (mayIgnore.test(path)) continue;
    const { text, size } = textFile(root, path, Math.min(3 * mib, 192 * mib - read));
    read += size;
    const next = rustLines(path, text);
    result.test += next.test;
    result.body += next.body;
  }
  return result;
}

function timingReport(root: string, dir: string) {
  if (basename(dir) !== "cargo-timings") throw new Error("Expected a Cargo timing directory.");
  const path = verifiedPath(root, dir);
  const directory = opendirSync(path);
  const names: string[] = [];
  let count = 0;
  try {
    for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
      if (++count > 512) throw new Error("Cargo timing inventory exceeds its bound.");
      if (entry.isFile() && /^cargo-timing-[A-Za-z0-9_.-]{1,100}\.html$/.test(entry.name)) names.push(entry.name);
    }
  } finally {
    directory.closeSync();
  }
  if (!names.length) throw new Error("Cargo timing inventory unavailable.");
  names.sort(asciiOrder);
  return cargoTopTen(textFile(root, dir + "/" + names.at(-1), 28 * mib).text);
}

function main() {
  const lines = ["## Rust build audit", ""];
  let root: string | undefined;
  try {
    const candidate = process.env.GITHUB_WORKSPACE;
    if (candidate && isAbsolute(candidate) && realpathSync(candidate) === realpathSync(process.cwd())) {
      root = realpathSync(candidate);
    }
  } catch {}
  try {
    if (!root) throw new Error("No verified working directory.");
    const { test, body } = trackedRust(root);
    const ratio = body ? " (" + (100 * test / body).toFixed(1) + "%)" : " (ratio not defined)";
    lines.push("- Estimated tracked test/source Rust lines (excluding fixtures, goldens, vendor and build output): " +
      test + " / " + body + ratio, "");
  } catch {
    console.log("::warning::Tracked Rust line estimate is unavailable.");
    lines.push("- Tracked Rust line estimate unavailable.", "");
  }
  try {
    if (!root) throw new Error("No verified working directory.");
    const top = timingReport(root, process.env.INPUT_TIMINGS_DIR ?? "target/cargo-timings");
    lines.push("| Crate | Sum of compiled unit duration (s; not wall clock) |", "| --- | ---: |",
      ...top.map(([name, time]) => "| " + name + " | " + time.toFixed(2) + " |"));
  } catch {
    console.log("::warning::Cargo timing summary is unavailable.");
    lines.push("- Cargo timing summary unavailable.");
  }
  const message = lines.join("\n") + "\n";
  if (process.env.GITHUB_STEP_SUMMARY) {
    try { appendFileSync(process.env.GITHUB_STEP_SUMMARY, message); }
    catch { console.log("::warning::Could not append the build audit to the step summary."); }
  }
  console.log(message);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
