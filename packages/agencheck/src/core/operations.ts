import { readdir, readFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { PROTOCOL_VERSION, type AgentInfo } from "../protocol/types.js";
import { validateAgentResult } from "../protocol/validate.js";
import { createAdapter, executesLocalCode, resolveDataset, type AgentConfig, type LoadedConfig } from "./config.js";
import { datasetRef, streamCases, validateDatasetFile, writeCases, loadCases } from "./datasets/load.js";
import type { EvalCase } from "./datasets/types.js";
import { MetricRegistry } from "./metrics/registry.js";
import { createJudge } from "./judges/judges.js";
import { runEvaluation } from "./runner/runner.js";
import type { CaseResult, RunReport } from "./runner/types.js";
import { RunStore } from "./storage/store.js";
import { normalizeTrace } from "./traces/normalize.js";

export function store(cfg: LoadedConfig): RunStore {
  return new RunStore(path.resolve(cfg.root, cfg.config.outputDir ?? ".agencheck"));
}

// ---------- discover ----------

export interface DiscoveredAgent {
  id: string;
  source: "config" | "scan";
  type: AgentConfig["type"];
  location: string;
  trusted?: boolean;
  suggestedConfig?: AgentConfig;
}

const SKIP = new Set(["node_modules", ".git", ".agencheck", "dist", "build", ".venv", "venv", "__pycache__"]);
const MARKERS: Array<{ re: RegExp; type: "module" | "subprocess" }> = [
  { re: /from\s+agencheck\s+import|import\s+agencheck/, type: "subprocess" },
  { re: /export\s+(const|async function|function)\s+agentInfo|from\s+["']agencheck["']/, type: "module" },
];

async function scan(dir: string, depth: number, out: string[]): Promise<void> {
  if (depth < 0) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (SKIP.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) await scan(p, depth - 1, out);
    else if (/\.(py|mjs|js)$/.test(e.name)) out.push(p);
  }
}

/** Lists configured agents and scans the project for likely agent entry points (never auto-registers them). */
export async function discoverAgents(cfg: LoadedConfig): Promise<DiscoveredAgent[]> {
  const found: DiscoveredAgent[] = Object.entries(cfg.config.agents).map(([id, a]) => ({
    id, source: "config", type: a.type,
    location: a.type === "http" ? a.url : a.type === "subprocess" ? a.command.join(" ") : a.path,
    trusted: executesLocalCode(a) ? !!(a as { trusted?: boolean }).trusted : undefined,
  }));
  const known = new Set(found.map((f) => path.resolve(cfg.root, f.location.split(" ").pop() ?? "")));
  const files: string[] = [];
  await scan(cfg.root, 4, files);
  for (const f of files) {
    if (known.has(f) || f.includes(`${path.sep}packages${path.sep}`) || /\.test\.|[\\/]tests?[\\/]/.test(f)) continue;
    let text: string;
    try {
      text = await readFile(f, "utf8");
    } catch {
      continue;
    }
    const m = MARKERS.find((mk) => mk.re.test(text));
    if (!m || /\bserve_http\b|\bcreateServer\b/.test(text)) continue;
    const rel = path.relative(cfg.root, f).split(path.sep).join("/");
    const id = path.basename(path.dirname(f)) + "-" + path.basename(f).replace(/\.\w+$/, "");
    found.push({
      id, source: "scan", type: m.type, location: rel,
      suggestedConfig: m.type === "subprocess" ? { type: "subprocess", command: ["python", rel], trusted: false } : { type: "module", path: rel, trusted: false },
    });
  }
  return found;
}

// ---------- validate ----------

export interface AgentValidation {
  agentId: string;
  ok: boolean;
  authorized: boolean;
  info?: AgentInfo;
  checks: Array<{ check: string; ok: boolean; detail: string }>;
  inferredLevel?: number;
}

export async function validateAgent(cfg: LoadedConfig, agentId: string, opts: { allowExec?: boolean; probe?: unknown } = {}): Promise<AgentValidation> {
  const a = cfg.config.agents[agentId];
  const checks: AgentValidation["checks"] = [];
  if (!a) return { agentId, ok: false, authorized: false, checks: [{ check: "configured", ok: false, detail: `No agent "${agentId}" in config.` }] };
  checks.push({ check: "configured", ok: true, detail: `${a.type} agent` });
  const authorized = !executesLocalCode(a) || !!(a as { trusted?: boolean }).trusted || !!opts.allowExec;
  checks.push({ check: "authorized", ok: authorized, detail: executesLocalCode(a) ? (authorized ? "local execution authorized" : 'runs local code: set "trusted": true or pass --allow-exec') : "remote (HTTP) agent" });
  if (!authorized) return { agentId, ok: false, authorized, checks };

  let adapter;
  try {
    adapter = await createAdapter(agentId, a, cfg.root, opts);
    checks.push({ check: "adapter", ok: true, detail: "adapter created" });
  } catch (e) {
    checks.push({ check: "adapter", ok: false, detail: (e as Error).message });
    return { agentId, ok: false, authorized, checks };
  }
  let info: AgentInfo | undefined;
  try {
    info = await adapter.describe?.();
  } catch { /* optional */ }
  checks.push({ check: "describe", ok: true, detail: info ? `${info.name}${info.version ? ` v${info.version}` : ""}${info.framework ? ` (${info.framework})` : ""}` : "no capability declaration (optional) — compatibility inferred from probe" });
  if (info?.protocolVersion) {
    const major = info.protocolVersion.split(".")[0];
    const ok = major === PROTOCOL_VERSION.split(".")[0];
    checks.push({ check: "protocol version", ok, detail: ok ? `agent speaks ${info.protocolVersion}` : `agent speaks ${info.protocolVersion}, Agencheck speaks ${PROTOCOL_VERSION}` });
  }
  let inferredLevel: number | undefined = info?.capabilities?.level;
  if (opts.probe !== undefined) {
    const started = Date.now();
    try {
      const result = await adapter.execute({ protocolVersion: PROTOCOL_VERSION, input: opts.probe, sessionId: "agencheck-validate", metadata: { probe: true } }, { signal: AbortSignal.timeout(cfg.config.runner?.timeoutMs ?? 30_000) });
      const issues = validateAgentResult(result);
      checks.push({ check: "probe result", ok: issues.length === 0 && result.error?.code !== "protocol_violation", detail: issues.length ? issues.map((i) => `${i.path}: ${i.message}`).join("; ") : `status ${result.status} in ${Date.now() - started} ms${result.error ? ` (${result.error.code}: ${result.error.message})` : ""}` });
      const t = normalizeTrace(result);
      inferredLevel ??= !t.available ? 1 : t.handoffs.length || t.events.some((e) => e.type.startsWith("memory_")) ? 3 : 2;
      checks.push({ check: "trace", ok: true, detail: t.available ? `${t.source} trace with ${t.toolCalls.length} tool call(s)` : "no trace — tool metrics will be not_evaluable (Level 1)" });
    } catch (e) {
      checks.push({ check: "probe result", ok: false, detail: (e as Error).message });
    }
  }
  return { agentId, ok: checks.every((c) => c.ok), authorized, info, checks, inferredLevel };
}

// ---------- datasets ----------

export async function listDatasets(cfg: LoadedConfig): Promise<Array<{ id: string; path: string; ok: boolean; cases: number; hash?: string; issues: string[] }>> {
  const out = [];
  for (const [id, rel] of Object.entries(cfg.config.datasets ?? {})) {
    const p = path.resolve(cfg.root, rel);
    if (!existsSync(p)) { out.push({ id, path: rel, ok: false, cases: 0, issues: ["file not found"] }); continue; }
    const v = await validateDatasetFile(p);
    out.push({ id, path: rel, ok: v.ok, cases: v.count, hash: v.ok ? (await datasetRef(p)).hash.slice(0, 12) : undefined, issues: v.issues });
  }
  return out;
}

/**
 * Writes proposed cases to <outputDir>/proposed/<name>.jsonl for human review.
 * It never writes into configured dataset files, so an agent cannot edit its own expected results.
 */
export async function generateDataset(cfg: LoadedConfig, name: string, cases: Array<Partial<EvalCase> & { input: unknown }>): Promise<{ file: string; count: number }> {
  if (!/^[\w-]+$/.test(name)) throw new Error("Dataset name may only contain letters, digits, '-' and '_'.");
  const dir = path.join(store(cfg).dir, "proposed");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `${name}.jsonl`);
  const normalized: EvalCase[] = cases.map((c, i) => ({ id: c.id ?? `${name}-${String(i + 1).padStart(3, "0")}`, input: c.input, ...(c.context ? { context: c.context } : {}), ...(c.expected ? { expected: c.expected } : {}), tags: [...(c.tags ?? []), "proposed"] }));
  await writeCases(file, normalized);
  return { file, count: normalized.length };
}

// ---------- run ----------

export interface RunRequest {
  agentId: string;
  dataset: string;
  metrics?: string[];
  tags?: string[];
  concurrency?: number;
  timeoutMs?: number;
  retries?: number;
  repetitions?: number;
  allowExec?: boolean;
  signal?: AbortSignal;
  onCaseComplete?: (c: CaseResult, done: number) => void;
}

export async function runFromConfig(cfg: LoadedConfig, req: RunRequest): Promise<{ report: RunReport; file: string }> {
  const a = cfg.config.agents[req.agentId];
  if (!a) throw new Error(`Unknown agent "${req.agentId}". Configured: ${Object.keys(cfg.config.agents).join(", ") || "(none)"}`);
  const adapter = await createAdapter(req.agentId, a, cfg.root, { allowExec: req.allowExec });
  const ds = resolveDataset(cfg, req.dataset);
  const ref = await datasetRef(ds.path, ds.id);
  const r = cfg.config.runner ?? {};
  const report = await runEvaluation({
    agent: adapter,
    agentId: req.agentId,
    cases: streamCases(ds.path),
    dataset: ref,
    metrics: req.metrics?.length ? req.metrics : cfg.config.metrics,
    registry: new MetricRegistry(),
    judge: createJudge(cfg.config.judge),
    concurrency: req.concurrency ?? r.concurrency,
    timeoutMs: req.timeoutMs ?? r.timeoutMs,
    retries: req.retries ?? r.retries,
    repetitions: req.repetitions ?? r.repetitions,
    passThreshold: r.passThreshold,
    tags: req.tags,
    redactFields: cfg.config.redactFields,
    signal: req.signal,
    onCaseComplete: req.onCaseComplete,
  });
  await adapter.close?.();
  const file = await store(cfg).save(report);
  return { report, file };
}

export function inspectCase(report: RunReport, caseId?: string): CaseResult | CaseResult[] {
  if (caseId) {
    const c = report.cases.find((x) => x.caseId === caseId);
    if (!c) throw new Error(`Case "${caseId}" not in run ${report.runId}`);
    return c;
  }
  return report.cases.filter((c) => c.verdict !== "passed");
}

export { loadCases };
