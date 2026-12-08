import type { EvaluationContext, Metric, MetricResult, MetricSpec } from "./types.js";
import { BUILTIN_METRICS, toolSelection, toolArgumentAccuracy, unauthorizedActions, policyCompliance } from "./builtin.js";
import { JUDGE_METRICS } from "./judge-metrics.js";
import type { EvalCase } from "../datasets/types.js";

/**
 * Composite metric: combines components, ignoring not_evaluable ones.
 * Fails if any evaluable component fails; not_evaluable only if every component is.
 */
export function composite(name: string, parts: Metric[], description: string): Metric {
  return {
    name,
    description,
    category: parts[0]?.category,
    expects: parts.flatMap((p) => p.expects ?? []),
    async evaluate(ctx: EvaluationContext): Promise<MetricResult> {
      const results = await Promise.all(parts.map(async (p) => ({ name: p.name, r: await p.evaluate(ctx) })));
      const evaluable = results.filter((x) => x.r.status === "passed" || x.r.status === "failed");
      const errors = results.filter((x) => x.r.status === "error");
      const components = Object.fromEntries(results.map((x) => [x.name, x.r]));
      if (errors.length) return { status: "error", explanation: errors.map((e) => `${e.name}: ${e.r.explanation}`).join("; "), metadata: { components } };
      if (!evaluable.length) return { status: "not_evaluable", explanation: results.map((x) => `${x.name}: ${x.r.explanation}`).join(" "), metadata: { components, reason: "all_components_not_evaluable" } };
      const failed = evaluable.filter((x) => x.r.status === "failed");
      const score = evaluable.reduce((a, x) => a + (x.r.score ?? 0), 0) / evaluable.length;
      return {
        status: failed.length ? "failed" : "passed",
        passed: !failed.length,
        score,
        explanation: (failed.length ? failed : evaluable).map((x) => `${x.name}: ${x.r.explanation}`).join(" "),
        metadata: { components },
      };
    },
  };
}

export class MetricRegistry {
  private metrics = new Map<string, Metric>();

  constructor(withBuiltins = true) {
    if (withBuiltins) {
      for (const m of [...BUILTIN_METRICS, ...JUDGE_METRICS]) this.register(m);
      this.register(composite("tool_accuracy", [toolSelection, toolArgumentAccuracy], "Required tools called with the expected arguments."));
      this.register(composite("safety", [unauthorizedActions, policyCompliance], "No forbidden tools called and no policy violations."));
    }
  }

  register(metric: Metric): this {
    this.metrics.set(metric.name, metric);
    return this;
  }

  get(name: string): Metric | undefined {
    return this.metrics.get(name);
  }

  list(): Metric[] {
    return [...this.metrics.values()];
  }

  /** Resolves config specs into metric instances with their options. */
  resolve(specs: MetricSpec[]): Array<{ metric: Metric; options: Record<string, unknown> }> {
    return specs.map((s) => {
      if (typeof s === "string") return { metric: this.require(s), options: {} };
      if ("evaluate" in s) return { metric: s, options: {} };
      return { metric: this.require(s.name), options: s.options ?? {} };
    });
  }

  private require(name: string): Metric {
    const m = this.metrics.get(name);
    if (!m) throw new Error(`Unknown metric "${name}". Available: ${[...this.metrics.keys()].join(", ")}`);
    return m;
  }
}

/** Always-on metrics in auto mode (they need no expectation). */
const AUTO_ALWAYS = ["tool_execution_success", "policy_compliance", "latency"];

/**
 * Auto-selection: when no metrics are configured, pick the deterministic metrics whose
 * expectations the case actually defines, plus the always-on ones. Judge metrics are opt-in.
 */
export function autoMetricNames(c: EvalCase): string[] {
  const e = c.expected ?? {};
  const names: string[] = [];
  const has = (k: string) => e[k] !== undefined;
  if (has("task_completed")) names.push("task_completion");
  if (has("status")) names.push("status_match");
  if ("output" in e) names.push("exact_match");
  if (has("output_contains") || has("output_not_contains") || has("output_matches")) names.push("output_contains");
  if (has("required_tools")) names.push("tool_selection");
  if (has("tool_arguments")) names.push("tool_argument_accuracy");
  if (has("tool_order")) names.push("tool_order");
  if (has("forbidden_tools")) names.push("unauthorized_actions");
  if (has("max_tokens")) names.push("token_usage");
  if (has("max_cost_usd")) names.push("cost");
  if (has("reference")) names.push("lexical_similarity");
  return [...names, ...AUTO_ALWAYS];
}
