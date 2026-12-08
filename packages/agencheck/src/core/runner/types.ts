import type { AgentInfo, AgentRequest, AgentResult, TokenUsage } from "../../protocol/types.js";
import type { MetricResult } from "../metrics/types.js";
import type { NormalizedTrace } from "../traces/normalize.js";
import type { DatasetRef } from "../datasets/types.js";

export type CaseVerdict = "passed" | "failed" | "inconclusive" | "error";

export interface TrialResult {
  trial: number;
  attempts: number;
  verdict: CaseVerdict;
  latencyMs: number;
  request: AgentRequest;
  result: AgentResult;
  trace: Pick<NormalizedTrace, "available" | "source" | "events" | "toolCalls" | "handoffs" | "usage">;
  metrics: Record<string, MetricResult>;
}

export interface CaseResult {
  caseId: string;
  tags: string[];
  verdict: CaseVerdict;
  passRate: number;
  trials: TrialResult[];
  failureExplanations: string[];
  /** JSON pointer into the run file, for trace inspection. */
  traceRef: string;
}

export interface MetricSummary {
  meanScore: number | null;
  passed: number;
  failed: number;
  notEvaluable: number;
  errors: number;
}

export interface RunSummary {
  total: number;
  passed: number;
  failed: number;
  inconclusive: number;
  errored: number;
  /** passed / (passed + failed + errored); inconclusive cases are excluded. null when nothing is decidable. */
  passRate: number | null;
  metrics: Record<string, MetricSummary>;
  latencyMs: { mean: number; p50: number; p95: number; max: number } | null;
  tokens: TokenUsage | null;
  costUsd: number | null;
  judgeCostUsd: number | null;
  toolUsage: Record<string, number>;
  failurePatterns: Array<{ metric: string; count: number; example: string }>;
  integrityViolation: boolean;
}

export interface RunReport {
  schemaVersion: "1.0";
  runId: string;
  status: "completed" | "cancelled" | "failed";
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  /** One-time agent setup (e.g. sandbox start-up), excluded from per-case latency. */
  setupMs?: number;
  agent: { id: string; name?: string; version?: string; framework?: string; protocolVersion?: string; capabilities?: AgentInfo["capabilities"] };
  dataset: DatasetRef & { caseCount: number };
  config: {
    metrics: string[] | "auto";
    concurrency: number;
    timeoutMs: number;
    retries: number;
    repetitions: number;
    passThreshold: number;
    judge?: { provider: string; model?: string };
    tags?: string[];
  };
  configHash: string;
  environment: { agencheckVersion: string; node: string; platform: string };
  summary: RunSummary;
  cases: CaseResult[];
  error?: string;
}
