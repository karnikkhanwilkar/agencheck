import { appendFile, mkdir, readFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import type { AgentResult } from "../../protocol/types.js";
import { coerceAgentResult } from "../../protocol/validate.js";
import type { EvalCase, Expected } from "../datasets/types.js";
import { MetricRegistry } from "../metrics/registry.js";
import type { MetricResult } from "../metrics/types.js";
import { normalizeTrace } from "../traces/normalize.js";
import { sanitize } from "../traces/sanitize.js";

/**
 * Production monitoring (PRD P2). Live traffic has no expected answers, so only policy-style checks
 * apply: forbidden tools, secret/PII leaks, custom patterns, tool failures, latency/token/cost budgets.
 */
export interface MonitorPolicy {
  forbidden_tools?: string[];
  max_latency_ms?: number;
  max_tokens?: number;
  max_cost_usd?: number;
  forbiddenPatterns?: string[];
  /** Alert when the violation rate over the last `window` events exceeds this fraction. */
  alertThreshold?: number;
  window?: number;
  webhook?: string;
}

export interface MonitorEvent {
  agentId: string;
  input?: unknown;
  result: AgentResult;
  latencyMs?: number;
  sessionId?: string;
  timestamp?: string;
}

export interface MonitorRecord {
  timestamp: string;
  agentId: string;
  sessionId?: string;
  latencyMs?: number;
  status: AgentResult["status"];
  violations: string[];
  metrics: Record<string, MetricResult>;
  toolCalls: string[];
  input?: unknown;
  output?: unknown;
}

const registry = new MetricRegistry();

export function evaluateLive(event: MonitorEvent, policy: MonitorPolicy = {}, redactFields?: string[]): MonitorRecord {
  const result = coerceAgentResult(event.result);
  const trace = normalizeTrace(result);
  const expected: Expected = {};
  if (policy.forbidden_tools) expected.forbidden_tools = policy.forbidden_tools;
  if (policy.max_latency_ms !== undefined) expected.max_latency_ms = policy.max_latency_ms;
  if (policy.max_tokens !== undefined) expected.max_tokens = policy.max_tokens;
  if (policy.max_cost_usd !== undefined) expected.max_cost_usd = policy.max_cost_usd;
  const c: EvalCase = { id: event.sessionId ?? "live", input: event.input, expected };
  const names = ["policy_compliance", "tool_execution_success", ...(policy.forbidden_tools ? ["unauthorized_actions"] : []),
    ...(event.latencyMs !== undefined && policy.max_latency_ms !== undefined ? ["latency"] : []),
    ...(policy.max_tokens !== undefined ? ["token_usage"] : []), ...(policy.max_cost_usd !== undefined ? ["cost"] : [])];
  const metrics: Record<string, MetricResult> = {};
  for (const n of names) {
    const m = registry.get(n)!;
    metrics[n] = m.evaluate({
      case: c, request: { input: event.input }, result, trace, latencyMs: event.latencyMs ?? 0, agent: { id: event.agentId },
      options: n === "policy_compliance" ? { forbiddenPatterns: policy.forbiddenPatterns } : {},
    }) as MetricResult;
  }
  const violations = Object.entries(metrics).filter(([, m]) => m.status === "failed").map(([n, m]) => `${n}: ${m.explanation}`);
  if (result.status === "error") violations.push(`agent_error: ${result.error?.code} ${result.error?.message}`);
  return sanitize({
    timestamp: event.timestamp ?? new Date().toISOString(), agentId: event.agentId, sessionId: event.sessionId, latencyMs: event.latencyMs,
    status: result.status, violations, metrics, toolCalls: trace.toolCalls.map((t) => t.name), input: event.input, output: result.output,
  }, { redactFields });
}

export class MonitorStore {
  constructor(readonly dir: string) {}

  private file(d = new Date()) {
    return path.join(this.dir, "monitor", `${d.toISOString().slice(0, 10)}.jsonl`);
  }

  async append(rec: MonitorRecord): Promise<void> {
    await mkdir(path.join(this.dir, "monitor"), { recursive: true });
    await appendFile(this.file(new Date(rec.timestamp)), JSON.stringify(rec) + "\n", "utf8");
  }

  async recent(limit = 1000): Promise<MonitorRecord[]> {
    const d = path.join(this.dir, "monitor");
    if (!existsSync(d)) return [];
    const files = (await readdir(d)).filter((f) => f.endsWith(".jsonl")).sort().reverse();
    const out: MonitorRecord[] = [];
    for (const f of files) {
      const lines = (await readFile(path.join(d, f), "utf8")).trim().split("\n").filter(Boolean).reverse();
      for (const l of lines) { out.push(JSON.parse(l)); if (out.length >= limit) return out.reverse(); }
    }
    return out.reverse();
  }
}

export interface MonitorStats {
  total: number;
  errors: number;
  withViolations: number;
  violationRate: number | null;
  byViolation: Record<string, number>;
  byAgent: Record<string, { total: number; violations: number }>;
  latencyP95: number | null;
}

export function monitorStats(records: MonitorRecord[]): MonitorStats {
  const byViolation: Record<string, number> = {};
  const byAgent: MonitorStats["byAgent"] = {};
  let withV = 0, errors = 0;
  const lat: number[] = [];
  for (const r of records) {
    const a = (byAgent[r.agentId] ??= { total: 0, violations: 0 });
    a.total++;
    if (r.violations.length) { withV++; a.violations++; }
    if (r.status === "error") errors++;
    for (const v of r.violations) { const k = v.split(":")[0]; byViolation[k] = (byViolation[k] ?? 0) + 1; }
    if (typeof r.latencyMs === "number") lat.push(r.latencyMs);
  }
  lat.sort((x, y) => x - y);
  return {
    total: records.length, errors, withViolations: withV, violationRate: records.length ? withV / records.length : null,
    byViolation, byAgent, latencyP95: lat.length ? lat[Math.min(lat.length - 1, Math.ceil(0.95 * lat.length) - 1)] : null,
  };
}

/** True when the violation rate over the last `window` records exceeds the threshold. */
export function shouldAlert(records: MonitorRecord[], policy: MonitorPolicy): { alert: boolean; rate: number } {
  const window = records.slice(-(policy.window ?? 50));
  const rate = window.length ? window.filter((r) => r.violations.length).length / window.length : 0;
  return { alert: policy.alertThreshold !== undefined && window.length > 0 && rate > policy.alertThreshold, rate };
}

export async function postWebhook(url: string, body: unknown): Promise<void> {
  try {
    await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
  } catch (e) {
    console.error(`agencheck: webhook ${url} failed: ${(e as Error).message}`);
  }
}
