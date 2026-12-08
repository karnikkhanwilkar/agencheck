import type { EvaluationContext, Metric, MetricResult } from "./types.js";
import { outputText } from "./builtin.js";

const PRESET_RUBRICS: Record<string, string> = {
  response_relevance: "The response directly addresses the user's request, stays on topic, and gives the user what they asked for.",
  groundedness: "Every factual claim in the response is supported by the reference/evidence or by tool results. Unsupported claims lower the score.",
  trajectory_quality: "The agent chose sensible tools in a sensible order, avoided unnecessary or redundant calls, and its final answer follows from the tool results.",
};

/**
 * LLM-as-a-judge metric (FR-05). Options:
 *   rubric       — overrides case.expected.rubric / the preset
 *   threshold    — pass threshold on the [0,1] score (default 0.7)
 *   repetitions  — judge N times; reports mean, spread and disagreement (default 1)
 */
export function judgeMetric(name: string, presetRubric?: string): Metric {
  return {
    name,
    category: name === "trajectory_quality" ? "reasoning" : "output",
    description: `LLM judge${presetRubric ? `: ${presetRubric}` : " scored against case.expected.rubric"}`,
    expects: presetRubric ? [] : ["rubric"],
    async evaluate(ctx: EvaluationContext): Promise<MetricResult> {
      const rubric = (ctx.options.rubric as string | undefined) ?? (presetRubric ? undefined : ctx.case.expected?.rubric) ?? presetRubric;
      if (!rubric) return { status: "not_evaluable", explanation: "No rubric (expected.rubric or options.rubric).", metadata: { reason: "no_expectation" } };
      if (!ctx.judge) return { status: "not_evaluable", explanation: 'No judge configured. Add "judge": {"provider": ...} to the config (use "mock" for offline runs).', metadata: { reason: "no_judge" } };
      if (name === "groundedness" && !ctx.case.expected?.reference && !ctx.trace.toolCalls.length)
        return { status: "not_evaluable", explanation: "Groundedness needs evidence: expected.reference or tool results.", metadata: { reason: "missing_evidence" } };
      if (name === "trajectory_quality" && !ctx.trace.available)
        return { status: "not_evaluable", explanation: "Trajectory quality needs an execution trace.", metadata: { reason: "missing_trace" } };
      if (ctx.result.status !== "success") return { status: "failed", passed: false, score: 0, explanation: "Agent did not return a successful result." };

      const reps = Math.max(1, Number(ctx.options.repetitions ?? 1));
      const threshold = Number(ctx.options.threshold ?? 0.7);
      const scores: number[] = [];
      const explanations: string[] = [];
      let costUsd = 0, latencyMs = 0, inputTokens = 0, outputTokens = 0;
      for (let i = 0; i < reps; i++) {
        const v = await ctx.judge.judge({
          rubric,
          input: ctx.case.input,
          output: outputText(ctx.result.output),
          reference: ctx.case.expected?.reference,
          context: ctx.case.context,
          toolCalls: ctx.trace.toolCalls.map((t) => ({ name: t.name, arguments: t.arguments, status: t.status })),
        });
        scores.push(v.score);
        explanations.push(v.explanation);
        costUsd += v.usage?.costUsd ?? 0;
        latencyMs += v.latencyMs ?? 0;
        inputTokens += v.usage?.inputTokens ?? 0;
        outputTokens += v.usage?.outputTokens ?? 0;
      }
      const mean = scores.reduce((a, b) => a + b, 0) / scores.length;
      const spread = Math.max(...scores) - Math.min(...scores);
      const votesPass = scores.filter((s) => s >= threshold).length;
      const disagreement = reps > 1 && votesPass !== 0 && votesPass !== reps;
      return {
        status: mean >= threshold ? "passed" : "failed",
        passed: mean >= threshold,
        score: mean,
        explanation: `${explanations[0]}${reps > 1 ? ` (mean of ${reps} judgments, spread ${spread.toFixed(2)}${disagreement ? ", judges DISAGREE on pass/fail" : ""})` : ""}`,
        metadata: { judge: ctx.judge.name, model: ctx.judge.model, scores, threshold, disagreement, spread, judgeCostUsd: costUsd, judgeLatencyMs: latencyMs, judgeTokens: { inputTokens, outputTokens } },
      };
    },
  };
}

export const JUDGE_METRICS: Metric[] = [
  judgeMetric("llm_judge"),
  ...Object.entries(PRESET_RUBRICS).map(([n, r]) => judgeMetric(n, r)),
];
