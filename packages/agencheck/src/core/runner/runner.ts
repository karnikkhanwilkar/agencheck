import { randomBytes } from "node:crypto";
import os from "node:os";
import { PROTOCOL_VERSION, type AgentAdapter, type AgentInfo, type AgentRequest, type AgentResult } from "../../protocol/types.js";
import type { EvalCase, DatasetRef } from "../datasets/types.js";
import { hashFile, hashValue } from "../datasets/load.js";
import { MetricRegistry, autoMetricNames } from "../metrics/registry.js";
import type { Metric, MetricResult, MetricSpec } from "../metrics/types.js";
import { normalizeTrace } from "../traces/normalize.js";
import { sanitize } from "../traces/sanitize.js";
import type { Judge } from "../judges/types.js";
import type { CaseResult, CaseVerdict, MetricSummary, RunReport, RunSummary, TrialResult } from "./types.js";
import { VERSION } from "../../version.js";

export interface RunOptions {
  agent: AgentAdapter;
  agentId: string;
  cases: AsyncIterable<EvalCase> | Iterable<EvalCase>;
  dataset: DatasetRef;
  metrics?: MetricSpec[];
  registry?: MetricRegistry;
  concurrency?: number;
  timeoutMs?: number;
  retries?: number;
  repetitions?: number;
  passThreshold?: number;
  tags?: string[];
  judge?: Judge;
  embed?: (texts: string[]) => Promise<number[][]>;
  redactFields?: string[];
  signal?: AbortSignal;
  onCaseComplete?: (c: CaseResult, done: number) => void;
}

/** run-YYYYMMDD-HHMMSSmmm-<6 hex>: sorts chronologically and is unique. */
export function newRunId(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `run-${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}${String(d.getUTCMilliseconds()).padStart(3, "0")}-${randomBytes(3).toString("hex")}`;
}

class TimeoutError extends Error {}

async function executeWithTimeout(agent: AgentAdapter, req: AgentRequest, timeoutMs: number, outer?: AbortSignal): Promise<AgentResult> {
  const ctrl = new AbortController();
  const onOuter = () => ctrl.abort();
  outer?.addEventListener("abort", onOuter, { once: true });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      agent.execute(req, { signal: ctrl.signal }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { ctrl.abort(); reject(new TimeoutError(`Agent did not respond within ${timeoutMs} ms`)); }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", onOuter);
  }
}

function trialVerdict(c: EvalCase, result: AgentResult, metrics: Record<string, MetricResult>): CaseVerdict {
  const rs = Object.values(metrics);
  if (rs.some((m) => m.status === "error")) return "error";
  if (result.status === "error" && c.expected?.status !== "error") return "error";
  if (rs.some((m) => m.status === "failed")) return "failed";
  if (!rs.some((m) => m.status === "passed")) return "inconclusive";
  return "passed";
}

async function evaluateCase(c: EvalCase, o: Required<Pick<RunOptions, "timeoutMs" | "retries" | "repetitions" | "passThreshold">> & RunOptions, resolved: Array<{ metric: Metric; options: Record<string, unknown> }> | undefined, registry: MetricRegistry, info: AgentInfo | undefined, index: number): Promise<CaseResult> {
  const trials: TrialResult[] = [];
  for (let t = 0; t < o.repetitions; t++) {
    // The agent receives only input/context — never `expected` (PRD §10.10).
    const request: AgentRequest = structuredClone({
      protocolVersion: PROTOCOL_VERSION,
      input: c.input,
      context: c.context,
      sessionId: `${c.id}#${t + 1}`,
      metadata: { caseId: c.id, trial: t + 1, tags: c.tags ?? [] },
    });
    let result: AgentResult = { status: "error", error: { code: "not_run", message: "not run" } };
    let attempts = 0;
    let latencyMs = 0;
    for (;;) {
      attempts++;
      const started = performance.now();
      try {
        result = await executeWithTimeout(o.agent, request, o.timeoutMs, o.signal);
        latencyMs = Math.round(performance.now() - started);
        break;
      } catch (e) {
        latencyMs = Math.round(performance.now() - started);
        const timeout = e instanceof TimeoutError;
        result = { status: "error", error: { code: timeout ? "timeout" : "transport_error", message: (e as Error).message } };
        if (attempts > o.retries || o.signal?.aborted) break;
      }
    }

    const trace = normalizeTrace(result);
    const specs = resolved ?? registry.resolve(c.metrics ?? autoMetricNames(c));
    const metrics: Record<string, MetricResult> = {};
    for (const { metric, options } of specs) {
      try {
        metrics[metric.name] = await metric.evaluate({ case: c, request, result, trace, latencyMs, agent: { id: o.agentId, info }, options, judge: o.judge, embed: o.embed });
      } catch (e) {
        metrics[metric.name] = { status: "error", explanation: `Metric threw: ${(e as Error).message}` };
      }
    }
    trials.push({
      trial: t + 1,
      attempts,
      verdict: trialVerdict(c, result, metrics),
      latencyMs,
      request: sanitize(request, { redactFields: o.redactFields }),
      result: sanitize(result, { redactFields: o.redactFields }),
      trace: sanitize({ available: trace.available, source: trace.source, events: trace.events, toolCalls: trace.toolCalls, handoffs: trace.handoffs, usage: trace.usage }, { redactFields: o.redactFields }),
      metrics,
    });
  }

  const passed = trials.filter((t) => t.verdict === "passed").length;
  const passRate = passed / trials.length;
  let verdict: CaseVerdict;
  if (passRate >= o.passThreshold) verdict = "passed";
  else if (trials.every((t) => t.verdict === "error")) verdict = "error";
  else if (trials.every((t) => t.verdict === "inconclusive")) verdict = "inconclusive";
  else if (trials.some((t) => t.verdict === "failed" || t.verdict === "error")) verdict = "failed";
  else verdict = "inconclusive";

  const failureExplanations: string[] = [];
  for (const t of trials) {
    if (t.result.status === "error") failureExplanations.push(`trial ${t.trial}: agent error ${t.result.error?.code}: ${t.result.error?.message}`);
    for (const [name, m] of Object.entries(t.metrics))
      if (m.status === "failed" || m.status === "error") failureExplanations.push(`trial ${t.trial}: ${name} ${m.status} — ${m.explanation ?? ""}`);
  }
  return { caseId: c.id, tags: c.tags ?? [], verdict, passRate, trials, failureExplanations: [...new Set(failureExplanations)], traceRef: `#/cases/${index}/trials` };
}

function pct(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

export function summarize(cases: CaseResult[], integrityViolation = false): RunSummary {
  const count = (v: CaseVerdict) => cases.filter((c) => c.verdict === v).length;
  const passed = count("passed"), failed = count("failed"), inconclusive = count("inconclusive"), errored = count("error");
  const decidable = passed + failed + errored;
  const metrics: Record<string, MetricSummary> = {};
  const scoreAcc: Record<string, number[]> = {};
  const toolUsage: Record<string, number> = {};
  const latencies: number[] = [];
  const failures = new Map<string, { count: number; example: string }>();
  let inTok = 0, outTok = 0, haveTokens = false, cost = 0, haveCost = false, judgeCost = 0, haveJudge = false;

  for (const c of cases)
    for (const t of c.trials) {
      latencies.push(t.latencyMs);
      for (const tc of t.trace.toolCalls) toolUsage[tc.name] = (toolUsage[tc.name] ?? 0) + 1;
      const u = t.trace.usage;
      if (u && (u.inputTokens !== undefined || u.outputTokens !== undefined)) { haveTokens = true; inTok += u.inputTokens ?? 0; outTok += u.outputTokens ?? 0; }
      if (u?.costUsd !== undefined) { haveCost = true; cost += u.costUsd; }
      for (const [name, m] of Object.entries(t.metrics)) {
        const s = (metrics[name] ??= { meanScore: null, passed: 0, failed: 0, notEvaluable: 0, errors: 0 });
        if (m.status === "passed") s.passed++;
        else if (m.status === "failed") s.failed++;
        else if (m.status === "not_evaluable") s.notEvaluable++;
        else s.errors++;
        if (typeof m.score === "number" && (m.status === "passed" || m.status === "failed")) (scoreAcc[name] ??= []).push(m.score);
        if (typeof m.metadata?.judgeCostUsd === "number") { haveJudge = true; judgeCost += m.metadata.judgeCostUsd as number; }
        if (m.status === "failed" || m.status === "error") {
          const f = failures.get(name) ?? { count: 0, example: `${c.caseId}: ${m.explanation ?? ""}` };
          f.count++;
          failures.set(name, f);
        }
      }
    }
  for (const [name, arr] of Object.entries(scoreAcc)) metrics[name].meanScore = arr.reduce((a, b) => a + b, 0) / arr.length;
  const sorted = [...latencies].sort((a, b) => a - b);
  return {
    total: cases.length, passed, failed, inconclusive, errored,
    passRate: decidable ? passed / decidable : null,
    metrics,
    latencyMs: sorted.length ? { mean: Math.round(sorted.reduce((a, b) => a + b, 0) / sorted.length), p50: pct(sorted, 50), p95: pct(sorted, 95), max: sorted[sorted.length - 1] } : null,
    tokens: haveTokens ? { inputTokens: inTok, outputTokens: outTok, totalTokens: inTok + outTok } : null,
    costUsd: haveCost ? cost : null,
    judgeCostUsd: haveJudge ? judgeCost : null,
    toolUsage,
    failurePatterns: [...failures.entries()].map(([metric, f]) => ({ metric, ...f })).sort((a, b) => b.count - a.count),
    integrityViolation,
  };
}

/** Executes every case against the agent and produces a run report. Never throws for agent failures. */
export async function runEvaluation(opts: RunOptions): Promise<RunReport> {
  // Drop undefined keys first: `{ ...defaults, ...{ x: undefined } }` would erase the default.
  const defined = Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined)) as RunOptions;
  const o = { concurrency: 1, timeoutMs: 30_000, retries: 0, repetitions: 1, passThreshold: 1, ...defined };
  o.concurrency = Math.max(1, Math.floor(o.concurrency));
  o.repetitions = Math.max(1, Math.floor(o.repetitions));
  const registry = opts.registry ?? new MetricRegistry();
  const resolved = opts.metrics?.length ? registry.resolve(opts.metrics) : undefined;
  const runId = newRunId();
  const startedAt = new Date();
  // One-time setup (e.g. starting a sandbox container) is measured and reported separately,
  // so it never inflates per-case latency.
  let setupMs: number | undefined;
  try {
    const s = await opts.agent.setup?.();
    if (s) setupMs = s.setupMs;
  } catch { /* setup failures surface as per-case errors */ }
  let info: AgentInfo | undefined;
  try {
    info = await opts.agent.describe?.();
  } catch { /* describe is optional */ }

  const results: Array<CaseResult | undefined> = [];
  const iterator = (Symbol.asyncIterator in opts.cases ? (opts.cases as AsyncIterable<EvalCase>)[Symbol.asyncIterator]() : (async function* () { yield* opts.cases as Iterable<EvalCase>; })());
  let index = 0, done = 0;
  let fatal: Error | undefined;

  const worker = async () => {
    while (!o.signal?.aborted && !fatal) {
      let next: IteratorResult<EvalCase>;
      try {
        next = await iterator.next();
      } catch (e) {
        fatal = e as Error; // dataset errors abort the run but keep finished results
        return;
      }
      if (next.done) return;
      const c = next.value;
      if (o.tags?.length && !(c.tags ?? []).some((t) => o.tags!.includes(t))) continue;
      const i = index++;
      const r = await evaluateCase(c, o, resolved, registry, info, i);
      results[i] = r;
      done++;
      o.onCaseComplete?.(r, done);
    }
  };
  await Promise.all(Array.from({ length: o.concurrency }, worker));

  // Integrity: the dataset must not change while the agent runs (PRD §10.10).
  let integrityViolation = false;
  if (opts.dataset.path && opts.dataset.format !== "inline") {
    try {
      integrityViolation = (await hashFile(opts.dataset.path)) !== opts.dataset.hash;
    } catch {
      integrityViolation = true;
    }
  }

  const cases = results.filter((r): r is CaseResult => !!r);
  cases.forEach((c, i) => (c.traceRef = `#/cases/${i}/trials`));
  const finishedAt = new Date();
  const config: RunReport["config"] = {
    metrics: resolved ? resolved.map((r) => r.metric.name) : "auto",
    concurrency: o.concurrency, timeoutMs: o.timeoutMs, retries: o.retries, repetitions: o.repetitions, passThreshold: o.passThreshold,
    judge: o.judge ? { provider: o.judge.name, model: o.judge.model } : undefined,
    tags: o.tags,
  };
  return {
    schemaVersion: "1.0",
    runId,
    status: fatal ? "failed" : o.signal?.aborted ? "cancelled" : "completed",
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    ...(setupMs !== undefined ? { setupMs } : {}),
    agent: { id: opts.agentId, name: info?.name, version: info?.version, framework: info?.framework, protocolVersion: info?.protocolVersion, capabilities: info?.capabilities },
    dataset: { ...opts.dataset, caseCount: cases.length },
    config,
    configHash: hashValue({ config, metricOptions: opts.metrics }),
    environment: { agencheckVersion: VERSION, node: process.version, platform: `${os.platform()}-${os.arch()}` },
    summary: summarize(cases, integrityViolation),
    cases,
    error: fatal?.message,
  };
}
