import type { AgentInfo, AgentRequest, AgentResult } from "../../protocol/types.js";
import type { EvalCase } from "../datasets/types.js";
import type { NormalizedTrace } from "../traces/normalize.js";
import type { Judge } from "../judges/types.js";

export type MetricStatus = "passed" | "failed" | "not_evaluable" | "error";

/**
 * Score convention: every score is normalized to [0, 1], where 1 is best.
 * `passed` reflects the metric's threshold. Missing information yields
 * status "not_evaluable" with no score — never 0 and never a pass.
 */
export interface MetricResult {
  score?: number;
  passed?: boolean;
  status: MetricStatus;
  explanation?: string;
  metadata?: Record<string, unknown>;
}

export interface EvaluationContext {
  case: EvalCase;
  request: AgentRequest;
  result: AgentResult;
  trace: NormalizedTrace;
  latencyMs: number;
  agent: { id: string; info?: AgentInfo };
  options: Record<string, unknown>;
  judge?: Judge;
  embed?: (texts: string[]) => Promise<number[][]>;
}

export type MetricCategory = "task" | "output" | "reasoning" | "tools" | "safety" | "performance" | "custom";

export interface Metric {
  name: string;
  description?: string;
  category?: MetricCategory;
  /** Expected-case keys this metric consumes. Used to auto-select metrics. */
  expects?: string[];
  evaluate(context: EvaluationContext): Promise<MetricResult> | MetricResult;
}

export type MetricSpec = string | { name: string; options?: Record<string, unknown> } | Metric;
