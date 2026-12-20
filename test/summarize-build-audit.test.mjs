import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { cargoTopTen, rustLines } from "../actions/summarize-build-audit/dist/index.mjs";

const entry = fileURLToPath(new URL("../actions/summarize-build-audit/dist/index.mjs", import.meta.url));
const timing = records => "\n<script>\nthrow Error('This must not be evaluated');\nconst UNIT_DATA = [\n" +
  records.map(record => JSON.stringify(record)).join(",\n") + "\n];\n</script>\n";
test("JSON-only unit timing aggregation is capped, stable and not a wall-clock claim", () => {
  const sample = Array.from({ length: 13 }, (_, i) => ({ name: "crate_" + String(i).padStart(2, "0"), version: "1.0.0", duration: i }));
  sample.push({ name: "crate_00", version: "1.0.0", duration: 30 },
    { name: "crate_01", version: "2.0.1", duration: 12 },
    { name: "crate_00", version: "1.0.0", duration: 1 });
  const top = cargoTopTen(timing(sample));
  assert.equal(top.length, 10);
  assert.deepEqual(top.slice(0, 3), [["crate_00@1.0.0",31], ["crate_01@2.0.1",12], ["crate_12@1.0.0",12]]);
  assert.throws(() => cargoTopTen(timing(sample) + timing(sample)), /absent or duplicated/);
  assert.throws(() => cargoTopTen("const UNIT_DATA = [\n definitely not JSON\n];"));
  assert.throws(() => cargoTopTen(timing([{ name: "crate |\n", version: "1", duration: 9 }])), /Invalid/);
  assert.throws(() => cargoTopTen(timing([{ name: 17, version: "1", duration: 9 }])), /Invalid/);
  assert.throws(() => cargoTopTen(timing([{ name: "x", version: "1", duration: -1 }])), /Invalid/);
});
const rust = [
  "fn ordinary() {}",
  "// #[cfg(test)] mod not_a_test {}",
  'const TEXT: &str = r#"#[test] string_not_test { }"#;',
  "#[cfg(test)]",
  "mod tests {",
  "    #[test]",
  "    fn actual() { assert!(true); }",
  "}",
  "pub const A: u8 = 1;",
].join("\n") + "\n";
test("test line estimates cover marked modules/direct tests and exclude fixtures, pointers and vendor", () => {
  assert.deepEqual(rustLines("crates/example/src/lib.rs",rust),{test:5,body:4});
  assert.deepEqual(rustLines("tests/integration.rs",rust),{test:9,body:0});
  assert.deepEqual(rustLines("crates/a/src/module_test.rs","run"),{test:1,body:0});
  for (const path of ["crates/a/tests/fixtures/ex.rs","vendor/src/lib.rs","docs/README.md","target/example/lib.rs"]) {
    assert.deepEqual(rustLines(path,rust),{test:0,body:0});
  }
  assert.deepEqual(rustLines("tests/media.rs","version https://git-lfs.github.com/spec/v1\noid sha256:bad"),{test:0,body:0});
  assert.deepEqual(rustLines("src/main.rs", "#[test] fn test() {} #[test] fn also() {}\nfn later() {}\n"),{test:1,body:1});
});

function local(t) {
  const temp = mkdtempSync(join(tmpdir(),"build-audit-test-"));
  t.after(() => rmSync(temp,{recursive:true,force:true}));
  const repo = join(temp,"repo"), summary = join(temp,"summary");
  mkdirSync(repo);
  const git = (...args) => execFileSync("git",args,{cwd:repo,
    env:{...process.env,GIT_CONFIG_GLOBAL:devNull,GIT_CONFIG_NOSYSTEM:"1"},stdio:"pipe"});
  git("init","--quiet","--initial-branch=main");
  const write = (path,text,track = false) => {
    const dest = join(repo,path); mkdirSync(dirname(dest),{recursive:true}); writeFileSync(dest,text);
    if (track) git("add","--",path);
  };
  const run = (env = {}) => {
    writeFileSync(summary,"");
    const result = spawnSync(process.execPath,[entry],{cwd:repo,encoding:"utf8",timeout:20_000,
      env:{...process.env,GITHUB_WORKSPACE:repo,GITHUB_STEP_SUMMARY:summary,...env}});
    assert.equal(result.status,0,result.stderr);
    return {out:result.stdout,summary:readFileSync(summary,"utf8")};
  };
  return {temp,repo,write,run,git};
}

test("distributed Node action reads only tracked Rust sources and appends latest reported timing", t => {
  const f = local(t);
  f.write("src/lib.rs",rust,true);
  f.write("tests/fixtures/demo.rs","do not count this",true);
  f.write("untracked.rs","do not count this");
  f.write("target/cargo-timings/cargo-timing-20260501T000000Z.html",timing([{name:"old",version:"1",duration:5}]));
  f.write("target/cargo-timings/cargo-timing-20261220T000000Z.html",timing([{name:"new",version:"1.0.0",duration:0.21}]));
  const r = f.run();
  assert.doesNotMatch(r.out,/::warning::/);
  assert.match(r.summary,/5 \/ 4 \(125\.0%\)/);
  assert.match(r.summary, /new@1\.0\.0 \| 0\.21/);
  assert.match(r.summary,/not wall clock/);
  assert.doesNotMatch(r.summary,/old@|untracked/);
});

test("missing/malformed/private timing and unavailable source stay advisory, not zero or success proof", t => {
  const f = local(t);
  f.write("src/lib.rs",rust,true);
  const unavailable = /::warning::Cargo timing summary is unavailable/;
  assert.match(f.run().out,unavailable);
  f.write("target/cargo-timings/cargo-timing-20261221T000000Z.html","malformed");
  const r = f.run();
  assert.match(r.out,unavailable);
  assert.match(r.summary,/5 \/ 4/);
  assert.match(r.summary,/Cargo timing summary unavailable/);
  const outside = join(f.temp,"cargo-timings"); mkdirSync(outside);
  writeFileSync(join(outside,"cargo-timing-20261221T000000Z.html"),
    timing([{ name:"private_wrong_scope",version:"1",duration:100 }]));
  for (const path of [outside,"../cargo-timings","target/../target/cargo-timings","target",
    ".git/cargo-timings"]) {
    const o = f.run({INPUT_TIMINGS_DIR:path});
    assert.match(o.out,unavailable);
    assert.doesNotMatch(o.summary,/private_wrong_scope/);
  }
  const huge = join(f.repo,"target","cargo-timings","cargo-timing-20261222T000000Z.html");
  writeFileSync(huge,"");
  truncateSync(huge,28 * 1024 * 1024 + 1);
  assert.match(f.run().out,unavailable);
  if (process.platform !== "win32") {
    symlinkSync(outside,join(f.repo,"cargo-timings"),"dir");
    assert.match(f.run({INPUT_TIMINGS_DIR:"cargo-timings"}).out,unavailable);
    const privateSource = join(f.temp,"external.rs"); writeFileSync(privateSource,"outside\n");
    symlinkSync(privateSource,join(f.repo,"src","linked.rs"));
    f.git("add","--","src/linked.rs");
    const x = f.run();
    assert.match(x.summary,/Tracked Rust line estimate unavailable/);
    assert.doesNotMatch(x.summary,/5 \/ 4|outside/);
  }
});

test("Rust 1.100 Cargo --timings produces actual report consumable by the distributed action",
  {skip: process.env.BUILD_AUDIT_REAL_CARGO !== "1"},t => {
    const f = local(t);
    f.write("Cargo.toml",'[package]\nname="audit-smoke"\nversion="0.1.0"\nedition="2024"\n',true);
    f.write("src/lib.rs","pub fn hello() -> u32 { 7 }\n",true);
    const cargo = process.env.BUILD_AUDIT_CARGO_BIN ?? "cargo";
    const pinned = process.env.BUILD_AUDIT_CARGO_BIN ? [] : ["+1.100.0"];
    const command = (...args) => spawnSync(cargo,[...pinned,...args],{cwd:f.repo,
      encoding:"utf8",timeout:35_000,env:{...process.env,CARGO_TARGET_DIR:join(f.repo,"target")}});
    const version = command("--version");
    assert.equal(version.status,0,version.stderr);
    assert.match(version.stdout,/^cargo 1\.100\.0 /);
    const c = command("build","--offline","--timings");
    assert.equal(c.status,0,c.stderr);
    const r = f.run();
    assert.match(r.summary,/audit-smoke@0\.1\.0/);
    assert.match(r.summary,/0 \/ 1 \(0\.0%\)/);
    assert.doesNotMatch(r.out,/::warning::|unavailable/);
  });
