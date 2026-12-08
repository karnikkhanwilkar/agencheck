import { createReadStream } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import path from "node:path";
import type { DatasetRef, EvalCase } from "./types.js";

export class DatasetError extends Error {
  constructor(message: string, public readonly issues: string[] = []) {
    super(issues.length ? `${message}\n  - ${issues.join("\n  - ")}` : message);
  }
}

const EXPECTED_KEYS = new Set([
  "task_completed", "status", "output", "output_contains", "output_not_contains", "output_matches",
  "required_tools", "forbidden_tools", "tool_order", "tool_arguments", "max_latency_ms", "max_tokens",
  "max_cost_usd", "reference", "rubric",
]);

/** Validates one case. Returns human-readable issues (empty = valid). */
export function validateCase(c: unknown, where = "case"): string[] {
  const issues: string[] = [];
  if (!c || typeof c !== "object" || Array.isArray(c)) return [`${where}: must be an object`];
  const o = c as Record<string, unknown>;
  if (typeof o.id !== "string" || !o.id) issues.push(`${where}: "id" must be a non-empty string`);
  if (!("input" in o)) issues.push(`${where}: "input" is required`);
  if (o.tags !== undefined && (!Array.isArray(o.tags) || o.tags.some((t) => typeof t !== "string")))
    issues.push(`${where}: "tags" must be an array of strings`);
  if (o.context !== undefined && (typeof o.context !== "object" || o.context === null))
    issues.push(`${where}: "context" must be an object`);
  if (o.expected !== undefined) {
    const e = o.expected as Record<string, unknown>;
    if (typeof e !== "object" || e === null) issues.push(`${where}: "expected" must be an object`);
    else {
      for (const k of ["required_tools", "forbidden_tools", "tool_order"])
        if (e[k] !== undefined && (!Array.isArray(e[k]) || (e[k] as unknown[]).some((t) => typeof t !== "string")))
          issues.push(`${where}: expected.${k} must be an array of strings`);
      if (e.task_completed !== undefined && typeof e.task_completed !== "boolean")
        issues.push(`${where}: expected.task_completed must be boolean`);
      if (e.output_matches !== undefined) {
        try {
          new RegExp(String(e.output_matches));
        } catch {
          issues.push(`${where}: expected.output_matches is not a valid regex`);
        }
      }
      for (const k of ["max_latency_ms", "max_tokens", "max_cost_usd"])
        if (e[k] !== undefined && typeof e[k] !== "number") issues.push(`${where}: expected.${k} must be a number`);
      const unknown = Object.keys(e).filter((k) => !EXPECTED_KEYS.has(k));
      void unknown; // custom expected keys are allowed (consumed by custom metrics)
    }
  }
  return issues;
}

export async function hashFile(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(file).on("data", (d) => h.update(d)).on("end", () => resolve(h.digest("hex"))).on("error", reject);
  });
}

export function hashValue(v: unknown): string {
  return createHash("sha256").update(stableStringify(v)).digest("hex");
}

export function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${stableStringify((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v) ?? "null";
}

export function datasetFormat(file: string): "json" | "jsonl" {
  return /\.jsonl$|\.ndjson$/i.test(file) ? "jsonl" : "json";
}

/**
 * Streams cases from a JSON or JSONL file. JSONL is read line-by-line so large datasets are
 * never fully loaded into memory (PRD §9 performance targets).
 */
export async function* streamCases(file: string): AsyncGenerator<EvalCase> {
  const seen = new Set<string>();
  const check = (c: unknown, where: string): EvalCase => {
    const issues = validateCase(c, where);
    if (issues.length) throw new DatasetError(`Invalid dataset ${file}`, issues);
    const ec = c as EvalCase;
    if (seen.has(ec.id)) throw new DatasetError(`Invalid dataset ${file}`, [`${where}: duplicate id "${ec.id}"`]);
    seen.add(ec.id);
    return ec;
  };
  if (datasetFormat(file) === "jsonl") {
    const rl = createInterface({ input: createReadStream(file, "utf8"), crlfDelay: Infinity });
    let n = 0;
    for await (const line of rl) {
      n++;
      const t = line.trim();
      if (!t || t.startsWith("//")) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(t);
      } catch (e) {
        throw new DatasetError(`Invalid JSON on line ${n} of ${file}: ${(e as Error).message}`);
      }
      yield check(parsed, `line ${n}`);
    }
    return;
  }
  const text = await readFile(file, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new DatasetError(`Invalid JSON in ${file}: ${(e as Error).message}`);
  }
  const cases = Array.isArray(parsed) ? parsed : (parsed as { cases?: unknown[] })?.cases;
  if (!Array.isArray(cases)) throw new DatasetError(`${file}: expected an array of cases or {"cases": [...]}`);
  for (let i = 0; i < cases.length; i++) yield check(cases[i], `cases[${i}]`);
}

export async function loadCases(file: string): Promise<EvalCase[]> {
  const out: EvalCase[] = [];
  for await (const c of streamCases(file)) out.push(c);
  return out;
}

/** Validates a whole dataset file, collecting every issue instead of stopping at the first. */
export async function validateDatasetFile(file: string): Promise<{ ok: boolean; count: number; issues: string[] }> {
  try {
    const cases = await loadCases(file);
    return { ok: true, count: cases.length, issues: [] };
  } catch (e) {
    return { ok: false, count: 0, issues: e instanceof DatasetError && e.issues.length ? e.issues : [(e as Error).message] };
  }
}

export async function datasetRef(file: string, id?: string): Promise<DatasetRef> {
  let version: string | undefined;
  if (datasetFormat(file) === "json") {
    try {
      version = (JSON.parse(await readFile(file, "utf8")) as { version?: string }).version;
    } catch {
      /* ignore */
    }
  }
  return { id: id ?? path.basename(file).replace(/\.(jsonl?|ndjson)$/i, ""), path: file, hash: await hashFile(file), version, format: datasetFormat(file) };
}

/** Export cases to JSON or JSONL (dataset import/export, FR-02). */
export async function writeCases(file: string, cases: EvalCase[]): Promise<void> {
  const body = datasetFormat(file) === "jsonl" ? cases.map((c) => JSON.stringify(c)).join("\n") + "\n" : JSON.stringify(cases, null, 2) + "\n";
  await writeFile(file, body, "utf8");
}

/** TypeScript dataset definition helper. */
export function defineDataset(cases: EvalCase[]): EvalCase[] {
  const issues = cases.flatMap((c, i) => validateCase(c, `cases[${i}]`));
  if (issues.length) throw new DatasetError("Invalid dataset definition", issues);
  return cases;
}
