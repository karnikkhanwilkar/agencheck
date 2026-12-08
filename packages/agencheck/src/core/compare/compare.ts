import type { RunReport } from "../runner/types.js";

export interface MetricDelta { metric: string; before: number | null; after: number | null; delta: number | null }
export interface CaseChange { caseId: string; before: string; after: string }

export interface Comparison {
  baseline: string;
  candidate: string;
  sameDataset: boolean;
  passRate: { before: number | null; after: number | null; delta: number | null };
  metrics: MetricDelta[];
  latencyMeanMs: { before: number | null; after: number | null; delta: number | null };
  tokens: { before: number | null; after: number | null; delta: number | null };
  costUsd: { before: number | null; after: number | null; delta: number | null };
  toolUsage: Array<{ tool: string; before: number; after: number }>;
  regressions: CaseChange[];
  improvements: CaseChange[];
  newFailurePatterns: string[];
  regressed: boolean;
}

const d = (a: number | null | undefined, b: number | null | undefined) =>
  ({ before: a ?? null, after: b ?? null, delta: a != null && b != null ? b - a : null });

/**
 * Compares two runs (UC-05). `regressed` is true when any case went from passed to not-passed,
 * the pass rate dropped by more than `tolerance`, or a metric's mean score dropped by more than `tolerance`.
 */
export function compareRuns(baseline: RunReport, candidate: RunReport, tolerance = 0): Comparison {
  const names = new Set([...Object.keys(baseline.summary.metrics), ...Object.keys(candidate.summary.metrics)]);
  const metrics = [...names].sort().map((m) => ({ metric: m, ...d(baseline.summary.metrics[m]?.meanScore, candidate.summary.metrics[m]?.meanScore) }));
  const before = new Map(baseline.cases.map((c) => [c.caseId, c.verdict]));
  const regressions: CaseChange[] = [], improvements: CaseChange[] = [];
  for (const c of candidate.cases) {
    const b = before.get(c.caseId);
    if (!b) continue;
    if (b === "passed" && c.verdict !== "passed") regressions.push({ caseId: c.caseId, before: b, after: c.verdict });
    if (b !== "passed" && c.verdict === "passed") improvements.push({ caseId: c.caseId, before: b, after: c.verdict });
  }
  const tools = new Set([...Object.keys(baseline.summary.toolUsage), ...Object.keys(candidate.summary.toolUsage)]);
  const oldPatterns = new Set(baseline.summary.failurePatterns.map((p) => p.metric));
  const passRate = d(baseline.summary.passRate, candidate.summary.passRate);
  const regressed =
    regressions.length > 0 ||
    (passRate.delta !== null && passRate.delta < -tolerance) ||
    metrics.some((m) => m.delta !== null && m.delta < -tolerance - 1e-9);
  return {
    baseline: baseline.runId,
    candidate: candidate.runId,
    sameDataset: baseline.dataset.hash === candidate.dataset.hash,
    passRate,
    metrics,
    latencyMeanMs: d(baseline.summary.latencyMs?.mean, candidate.summary.latencyMs?.mean),
    tokens: d(baseline.summary.tokens?.totalTokens, candidate.summary.tokens?.totalTokens),
    costUsd: d(baseline.summary.costUsd, candidate.summary.costUsd),
    toolUsage: [...tools].sort().map((t) => ({ tool: t, before: baseline.summary.toolUsage[t] ?? 0, after: candidate.summary.toolUsage[t] ?? 0 })),
    regressions,
    improvements,
    newFailurePatterns: candidate.summary.failurePatterns.map((p) => p.metric).filter((m) => !oldPatterns.has(m)),
    regressed,
  };
}
