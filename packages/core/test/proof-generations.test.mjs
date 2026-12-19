import { deepEqual, equal, throws } from "node:assert/strict";
import { test } from "node:test";
import { selectGeneration, validateGenerations } from "../src/proof-generations.ts";

function policy(observe = "latest-per-job") {
  return {
    observe,
    signals: [
      { id: "v2", kind: "step", name: "Checkout current" },
      { id: "v1", kind: "step", name: "Checkout previous" },
      { id: "report", kind: "job", name: "Previous report" },
      { id: "aggregate", kind: "job", name: "Old aggregate" },
    ],
    conflicts: [["v2", "v1"], ["v2", "report"], ["v2", "aggregate"], ["v1", "aggregate"]],
    eras: [
      { id: "current", anyOf: [{ allOf: ["v2"] }], requiredJobs: ["Build", "Tests"] },
      { id: "old", anyOf: [{ allOf: ["aggregate"] }], requiredJobs: ["Build", "Tests", "Previous report", "Old aggregate"] },
      { id: "previous", anyOf: [
        { allOf: ["v1"] },
        { allOf: ["report"], minDistinctJobs: 2, jobNamesSubset: ["Build", "Tests", "Previous report"] },
      ], requiredJobs: ["Build", "Tests", "Previous report"] },
    ],
  };
}
const row = (name, markers = [], run_attempt = 1) => ({ name, steps: markers.map(name => ({ name })), run_attempt });
const era = (policy, rows) => {
  const result = selectGeneration(policy, rows);
  return result.kind === "selected" ? result.era.id : result.kind;
};

test("signal conflicts outrank precedence even if a weaker selector clause is unsatisfied", () => {
  const parsed = validateGenerations(policy());
  equal(era(parsed, [row("Build", ["Checkout current"]), row("Previous report"), row("Surprise")]), "mixed");
  equal(era(parsed, [row("Build", ["Checkout previous"]), row("Old aggregate")]), "mixed");
  equal(era(parsed, [row("Previous report"), row("Old aggregate")]), "old");
});

test("incomplete or unknown presence patterns never identify a historical generation", () => {
  const parsed = validateGenerations(policy());
  equal(era(parsed, [row("Previous report")]), "unmarked");
  equal(era(parsed, [row("Build"), row("Previous report")]), "previous");
  equal(era(parsed, [row("Build"), row("Unexpected"), row("Previous report")]), "unmarked");
  equal(era(parsed, [row("Build", ["checkout previous"])]), "unmarked");
});

test("attempt view is declared: earlier proof can indicate a mixed generation", () => {
  const rows = [row("Build", ["Checkout previous"], 1), row("Build", ["Checkout current"], 2)];
  equal(era(validateGenerations(policy()), rows), "current");
  equal(era(validateGenerations(policy("all-attempts")), rows), "mixed");
  const selected = selectGeneration(validateGenerations(policy("all-attempts")), rows.slice(1));
  equal(selected.kind, "selected");
  deepEqual(selected.era.requiredJobs, ["Build", "Tests"]);
});

test("configuration is bounded data, not user-supplied behavior", () => {
  const malicious = [null, { ...policy(), execute: () => false }, { ...policy(), observe: "unknown" }];
  for (const value of malicious) throws(() => validateGenerations(value), TypeError);
  for (const pair of [["v2", "v2"], ["v9", "v1"], ["v2"], ["v2", "v1", "report"], ["v1", "v2"]]) {
    const input = policy();
    input.conflicts.push(pair);
    throws(() => validateGenerations(input), TypeError);
  }
  const wrong = policy();
  wrong.eras[1].anyOf[0].allOf = ["not-a-signal"];
  throws(() => validateGenerations(wrong), TypeError);
});

test("validated data cannot be changed through original input references", () => {
  const raw = policy();
  const parsed = validateGenerations(raw);
  raw.eras[0].requiredJobs.splice(0, 2);
  raw.signals[0].name = "Unrelated";
  const selected = selectGeneration(parsed, [row("Build", ["Checkout current"])]);
  equal(selected.kind, "selected");
  deepEqual(selected.era.requiredJobs, ["Build", "Tests"]);
  throws(() => selected.era.requiredJobs.push("Extra"), TypeError);
});

// A genuinely passing older generation is still close-authorizing. The
// archived-cover branch is intentionally separate and never returns verified.
test("every close-authorizing generation must preserve failed and timed-out nested steps", async () => {
  const { readFileSync } = await import("node:fs");
  const { createProof } = await import("../src/proof.ts");
  for (const era of ["v1", "v2"]) {
    for (const status of ["failure", "timed_out"]) {
      const input = JSON.parse(readFileSync(new URL("../../../examples/tracker-profiles/audio-lens.json", import.meta.url), "utf8"));
      const item = input.generations.eras.find(candidate => candidate.id === era);
      item.stepFailures = item.stepFailures.filter(candidate => candidate !== status);
      throws(() => createProof(input), /must reject failed and timed-out/);
    }
  }
});
