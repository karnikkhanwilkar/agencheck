import path from "node:path";
import type { AgentAdapter } from "./protocol/types.js";
import { toAdapter, type AgentFunction } from "./adapters/adapters.js";
import { datasetRef, hashValue, streamCases } from "./core/datasets/load.js";
import type { EvalCase } from "./core/datasets/types.js";
import { MetricRegistry } from "./core/metrics/registry.js";
import type { Metric, MetricSpec } from "./core/metrics/types.js";
import { createJudge } from "./core/judges/judges.js";
import type { Judge, JudgeConfig } from "./core/judges/types.js";
import { runEvaluation } from "./core/runner/runner.js";
import type { RunReport } from "./core/runner/types.js";
import { RunStore } from "./core/storage/store.js";

export interface EvaluateOptions {
  agent: AgentAdapter | AgentFunction;
  agentId?: string;
  /** Path to a .json/.jsonl dataset, or an inline array of cases. */
  dataset: string | EvalCase[];
  metrics?: MetricSpec[];
  customMetrics?: Metric[];
  judge?: JudgeConfig | Judge;
  concurrency?: number;
  timeoutMs?: number;
  retries?: number;
  repetitions?: number;
  passThreshold?: number;
  tags?: string[];
  redactFields?: string[];
  signal?: AbortSignal;
  /** Persist the run to <outputDir>/runs (default: don't persist from the SDK). */
  outputDir?: string;
}

/**
 * Programmatic API:
 *   const report = await evaluate({ agent: myAgent, dataset: "./evals.json", metrics: ["task_completion", "tool_accuracy"] });
 *   console.log(report.summary);
 */
export async function evaluate(opts: EvaluateOptions): Promise<RunReport> {
  const registry = new MetricRegistry();
  for (const m of opts.customMetrics ?? []) registry.register(m);
  const agent = toAdapter(opts.agent);
  const inline = Array.isArray(opts.dataset);
  const ref = inline
    ? { id: "inline", hash: hashValue(opts.dataset), format: "inline" as const }
    : await datasetRef(path.resolve(opts.dataset as string));
  const report = await runEvaluation({
    agent,
    agentId: opts.agentId ?? agent.id ?? "agent",
    cases: inline ? (opts.dataset as EvalCase[]) : streamCases(ref.path!),
    dataset: ref,
    metrics: opts.metrics,
    registry,
    judge: createJudge(opts.judge),
    concurrency: opts.concurrency,
    timeoutMs: opts.timeoutMs,
    retries: opts.retries,
    repetitions: opts.repetitions,
    passThreshold: opts.passThreshold,
    tags: opts.tags,
    redactFields: opts.redactFields,
    signal: opts.signal,
  });
  if (opts.outputDir) await new RunStore(opts.outputDir).save(report);
  return report;
}
