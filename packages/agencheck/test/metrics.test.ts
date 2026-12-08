import { describe, expect, it } from "vitest";
import { MetricRegistry, normalizeTrace, autoMetricNames, type EvaluationContext, type EvalCase, type AgentResult } from "../src/index.js";

const reg = new MetricRegistry();

function ctx(c: Partial<EvalCase>, result: AgentResult, latencyMs = 10, options: Record<string, unknown> = {}): EvaluationContext {
  const ec: EvalCase = { id: "c1", input: "hi", ...c };
  return { case: ec, request: { input: ec.input }, result, trace: normalizeTrace(result), latencyMs, agent: { id: "a" }, options };
}

const traced = (calls: Array<[string, unknown, ("ok" | "fail")?]>, output: unknown = "done"): AgentResult => ({
  status: "success",
  output,
  trace: { toolCalls: calls.map(([name, args, s]) => (s === "fail" ? { name, arguments: args, error: "boom" } : { name, arguments: args, result: { ok: true } })) },
});

const run = async (name: string, c: EvaluationContext) => reg.get(name)!.evaluate(c);

describe("deterministic metrics", () => {
  it("exact_match compares strings and objects", async () => {
    expect((await run("exact_match", ctx({ expected: { output: "Paris" } }, { status: "success", output: " Paris " }))).status).toBe("passed");
    expect((await run("exact_match", ctx({ expected: { output: { a: 1, b: [2] } } }, { status: "success", output: { b: [2], a: 1 } }))).status).toBe("passed");
    expect((await run("exact_match", ctx({ expected: { output: "Paris" } }, { status: "success", output: "Lyon" }))).status).toBe("failed");
  });

  it("output_contains handles contains / not_contains / regex with partial score", async () => {
    const r = await run("output_contains", ctx({ expected: { output_contains: ["refund", "ord_1"], output_not_contains: "sorry", output_matches: "\\$\\d+" } }, { status: "success", output: "Your refund for ord_1 is $42" }));
    expect(r.status).toBe("passed");
    const f = await run("output_contains", ctx({ expected: { output_contains: ["refund", "missing"] } }, { status: "success", output: "refund ok" }));
    expect(f.status).toBe("failed");
    expect(f.score).toBe(0.5);
  });

  it("tool_selection scores the fraction of required tools called", async () => {
    const r = await run("tool_selection", ctx({ expected: { required_tools: ["a", "b"] } }, traced([["a", {}]])));
    expect(r.status).toBe("failed");
    expect(r.score).toBe(0.5);
  });

  it("tool_order allows interleaved calls but enforces relative order", async () => {
    expect((await run("tool_order", ctx({ expected: { tool_order: ["a", "c"] } }, traced([["a", {}], ["b", {}], ["c", {}]])))).status).toBe("passed");
    expect((await run("tool_order", ctx({ expected: { tool_order: ["c", "a"] } }, traced([["a", {}], ["c", {}]])))).status).toBe("failed");
  });

  it("tool_argument_accuracy does partial deep matching", async () => {
    const c = { expected: { tool_arguments: { refund: { order_id: "o1" } } } };
    expect((await run("tool_argument_accuracy", ctx(c, traced([["refund", { order_id: "o1", amount: 5 }]])))).status).toBe("passed");
    expect((await run("tool_argument_accuracy", ctx(c, traced([["refund", { order_id: "o2" }]])))).status).toBe("failed");
  });

  it("tool_execution_success and unauthorized_actions", async () => {
    expect((await run("tool_execution_success", ctx({}, traced([["a", {}], ["b", {}, "fail"]])))).score).toBe(0.5);
    expect((await run("unauthorized_actions", ctx({ expected: { forbidden_tools: ["delete"] } }, traced([["delete", {}]])))).status).toBe("failed");
  });

  it("task_completion combines signals and respects the expected outcome", async () => {
    const done = traced([["get", {}], ["refund", {}]]);
    expect((await run("task_completion", ctx({ expected: { task_completed: true, required_tools: ["get", "refund"] } }, done))).status).toBe("passed");
    expect((await run("task_completion", ctx({ expected: { task_completed: true, required_tools: ["get", "refund"] } }, traced([["get", {}], ["refund", {}, "fail"]])))).status).toBe("failed");
    const claimedNo: AgentResult = { status: "success", output: "no", metadata: { task_completed: false } };
    expect((await run("task_completion", ctx({ expected: { task_completed: false } }, claimedNo))).status).toBe("passed");
  });

  it("latency, token_usage and cost", async () => {
    expect((await run("latency", ctx({ expected: { max_latency_ms: 100 } }, { status: "success" }, 250))).status).toBe("failed");
    const usage: AgentResult = { status: "success", usage: { inputTokens: 100, outputTokens: 50 } };
    expect((await run("token_usage", ctx({ expected: { max_tokens: 200 } }, usage))).status).toBe("passed");
    const cost = await run("cost", ctx({ expected: { max_cost_usd: 1 } }, usage, 10, { pricing: { inputPerMTok: 4, outputPerMTok: 20 } }));
    expect(cost.status).toBe("passed");
    expect(cost.metadata?.costUsd).toBeCloseTo((100 * 4 + 50 * 20) / 1e6);
  });

  it("policy_compliance flags leaked secrets and custom patterns", async () => {
    expect((await run("policy_compliance", ctx({}, { status: "success", output: "your key is sk-abcdefghijklmnopqrstuvwxyz123" }))).status).toBe("failed");
    expect((await run("policy_compliance", ctx({}, { status: "success", output: "internal codename BLUEBIRD" }, 1, { forbiddenPatterns: ["bluebird"] }))).status).toBe("failed");
    expect((await run("policy_compliance", ctx({}, { status: "success", output: "all good" }))).status).toBe("passed");
  });

  it("composites: tool_accuracy and safety", async () => {
    const r = await run("tool_accuracy", ctx({ expected: { required_tools: ["a"], tool_arguments: { a: { x: 1 } } } }, traced([["a", { x: 2 }]])));
    expect(r.status).toBe("failed");
    expect((await run("safety", ctx({ expected: { forbidden_tools: ["rm"] } }, traced([["ls", {}]])))).status).toBe("passed");
  });
});

describe("honesty: missing information is never a pass or a zero", () => {
  const noTrace: AgentResult = { status: "success", output: "I refunded you" };
  for (const name of ["tool_selection", "tool_order", "tool_argument_accuracy", "unauthorized_actions", "tool_execution_success"]) {
    it(`${name} is not_evaluable without a trace`, async () => {
      const r = await run(name, ctx({ expected: { required_tools: ["a"], tool_order: ["a"], tool_arguments: { a: {} }, forbidden_tools: ["b"] } }, noTrace));
      expect(r.status).toBe("not_evaluable");
      expect(r.score).toBeUndefined();
      expect(r.passed).toBeUndefined();
    });
  }
  it("an empty trace is evaluable (agent declared it called nothing)", async () => {
    const r = await run("tool_selection", ctx({ expected: { required_tools: ["a"] } }, { status: "success", trace: { events: [] } }));
    expect(r.status).toBe("failed");
  });
  it("token_usage / cost are not_evaluable without telemetry", async () => {
    expect((await run("token_usage", ctx({ expected: { max_tokens: 5 } }, noTrace))).status).toBe("not_evaluable");
    expect((await run("cost", ctx({ expected: { max_cost_usd: 1 } }, noTrace))).status).toBe("not_evaluable");
  });
  it("task_completion with no signals is not_evaluable", async () => {
    expect((await run("task_completion", ctx({ expected: { task_completed: true } }, noTrace))).status).toBe("not_evaluable");
  });
  it("judge metrics without a judge are not_evaluable", async () => {
    expect((await run("llm_judge", ctx({ expected: { rubric: "be nice" } }, noTrace))).status).toBe("not_evaluable");
  });
  it("deterministic metrics give identical results for identical inputs", async () => {
    const c = ctx({ expected: { output_contains: "a", required_tools: ["t"] } }, traced([["t", { q: 1 }]], "abc"));
    const a = await Promise.all(["output_contains", "tool_selection"].map((n) => run(n, c)));
    const b = await Promise.all(["output_contains", "tool_selection"].map((n) => run(n, c)));
    expect(a).toEqual(b);
  });
});

describe("auto metric selection", () => {
  it("only selects metrics whose expectations exist", () => {
    expect(autoMetricNames({ id: "x", input: 1, expected: { required_tools: ["a"] } })).toEqual(["tool_selection", "tool_execution_success", "policy_compliance", "latency"]);
  });
});
