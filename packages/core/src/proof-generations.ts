// Interpret stable CI history from a typed, declarative policy. The caller
// supplies only data; a tracked run never supplies the generation rules.
type View = "latest-per-job" | "all-attempts";
type Signal = Readonly<{ id: string; kind: "job" | "step"; name: string }>;
type Clause = Readonly<{ allOf: readonly string[]; jobNamesSubset?: readonly string[]; minDistinctJobs?: number }>;
type Era = Readonly<{ id: string; anyOf: readonly Clause[]; requiredJobs: readonly string[] }>;
type Row = Readonly<{ name: string; run_attempt: number; steps: readonly ({ name?: string } | null)[] }>;

const MAX = 64;
const RESERVED = new Set(["mixed", "unmarked"]);
const IDENTIFIER = /^[a-z][a-z0-9-]{0,39}$/;

const validName = (value: unknown): value is string => typeof value === "string" && value.length > 0 &&
  value.length <= 250 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
const validId = (value: unknown): value is string => typeof value === "string" && IDENTIFIER.test(value) && !RESERVED.has(value);
function asObject(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (value === null || typeof value !== "object" ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) ||
      required.some((key) => !Object.hasOwn(value, key)) ||
      Reflect.ownKeys(value).some((key) => typeof key !== "string" || ![...required, ...optional].includes(key))) {
    throw new TypeError("invalid generation-policy fields");
  }
  return value as Record<string, unknown>;
}
function array(value: unknown, max = MAX): readonly unknown[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > max) throw new TypeError("invalid generation-policy list");
  return Array.from(value);
}
function strings(value: unknown, pred: (item: unknown) => item is string, max = MAX): readonly string[] {
  const items = array(value, max);
  if (!items.every(pred) || new Set(items).size !== items.length) throw new TypeError("invalid or duplicated generation-policy value");
  return Object.freeze(items);
}

export function validateGenerations(raw: unknown) {
  const value = asObject(raw, ["observe", "signals", "conflicts", "eras"]);
  const observe = value.observe;
  if (observe !== "latest-per-job" && observe !== "all-attempts") throw new TypeError("invalid generation observation mode");
  const signals = Object.freeze(array(value.signals).map((row): Signal => {
    const source = asObject(row, ["id", "kind", "name"]);
    if (!validId(source.id) || (source.kind !== "job" && source.kind !== "step") || !validName(source.name)) {
      throw new TypeError("invalid generation signal");
    }
    return Object.freeze({ id: source.id, kind: source.kind, name: source.name });
  }));
  const ids = new Set(signals.map((row) => row.id));
  if (ids.size !== signals.length || new Set(signals.map((row) => row.kind + ":" + row.name)).size !== signals.length) {
    throw new TypeError("duplicated generation signal");
  }
  const signalId = (item: unknown): item is string => typeof item === "string" && ids.has(item);
  if (!Array.isArray(value.conflicts) || value.conflicts.length > MAX) throw new TypeError("invalid generation conflicts");
  const conflicts = Object.freeze(Array.from(value.conflicts, (row) => {
    const pair = strings(row, signalId, 2);
    if (pair.length !== 2) throw new TypeError("a generation conflict must be a signal pair");
    return pair;
  }));
  if (new Set(conflicts.map(pair => [...pair].sort().join(":"))).size !== conflicts.length) {
    throw new TypeError("duplicated generation conflict");
  }
  const eras = Object.freeze(array(value.eras).map((row): Era => {
    const era = asObject(row, ["id", "anyOf", "requiredJobs"]);
    if (!validId(era.id)) throw new TypeError("invalid generation name");
    const requiredJobs = strings(era.requiredJobs, validName, 250);
    const anyOf = Object.freeze(array(era.anyOf).map((row): Clause => {
      const clause = asObject(row, ["allOf"], ["jobNamesSubset", "minDistinctJobs"]);
      const allOf = strings(clause.allOf, signalId);
      const jobNamesSubset = Object.hasOwn(clause, "jobNamesSubset") ? strings(clause.jobNamesSubset, validName, 250) : undefined;
      const minDistinctJobs = clause.minDistinctJobs;
      if (Object.hasOwn(clause, "minDistinctJobs") &&
          (typeof minDistinctJobs !== "number" || !Number.isSafeInteger(minDistinctJobs) || minDistinctJobs < 1 || minDistinctJobs > 250)) {
        throw new TypeError("invalid minimum generation job count");
      }
      if (typeof minDistinctJobs === "number" && jobNamesSubset != null && minDistinctJobs > jobNamesSubset.length) {
        throw new TypeError("generation conditions cannot be satisfied");
      }
      return Object.freeze({ allOf, jobNamesSubset, minDistinctJobs: typeof minDistinctJobs === "number" ? minDistinctJobs : undefined });
    }));
    return Object.freeze({ id: era.id, anyOf, requiredJobs });
  }));
  if (new Set(eras.map((era) => era.id)).size !== eras.length) throw new TypeError("duplicated generation name");
  return Object.freeze({ observe, signals, conflicts, eras });
}
export type GenerationPolicy = ReturnType<typeof validateGenerations>;
export type GenerationSelection = Readonly<{ kind: "mixed" | "unmarked" }> | Readonly<{ kind: "selected"; era: Era }>;

function latestRows(rows: readonly Row[]): readonly Row[] {
  const latest = new Map<string, Row>();
  for (const row of rows) {
    const earlier = latest.get(row.name);
    if (earlier == null || row.run_attempt > earlier.run_attempt) latest.set(row.name, row);
  }
  return Array.from(latest.values());
}

export function selectGeneration(policy: GenerationPolicy, rows: readonly Row[], observe: View = policy.observe): GenerationSelection {
  const considered = observe === "latest-per-job" ? latestRows(rows) : rows;
  const names = new Set(considered.map((row) => row.name));
  const steps = new Set(considered.flatMap((row) => row.steps.map((step) => step?.name)));
  const matched = new Set(policy.signals.filter((signal) => (signal.kind === "job" ? names : steps).has(signal.name)).map((signal) => signal.id));
  if (policy.conflicts.some((pair) => pair.every((id) => matched.has(id)))) return { kind: "mixed" };
  const era = policy.eras.find((generation) => generation.anyOf.some((clause) =>
    clause.allOf.every((id) => matched.has(id)) &&
    (clause.minDistinctJobs === undefined || names.size >= clause.minDistinctJobs) &&
    (clause.jobNamesSubset === undefined || Array.from(names).every((name) => clause.jobNamesSubset!.includes(name)))));
  return era === undefined ? { kind: "unmarked" } : { kind: "selected", era };
}
