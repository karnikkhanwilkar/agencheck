import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { evaluate, compareRuns, renderReport, RunStore, mockJudge, type AgentFunction, type EvalCase } from "../src/index.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const echoAgent: AgentFunction = async (input, ctx) => {
  if (input === "throw") throw Object.assign(new Error("kaboom"), { code: "boom" });
  if (input === "slow") await sleep(500);
  await ctx.trace.tool("lookup", { q: input }, () => ({ hit: true }));
  return `echo: ${input}`;
};

const cases: EvalCase[] = [
  { id: "ok", input: "hello", expected: { output_contains: "hello", required_tools: ["lookup"] } },
  { id: "wrong", input: "bye", expected: { output_contains: "hello" } },
  { id: "crash", input: "throw", expected: { output_contains: "x" } },
  { id: "expected-error", input: "throw", expected: { status: "error" } },
  { id: "nothing", input: "x", metrics: ["token_usage"] },
];

describe("runner", () => {
  it("produces correct verdicts and a complete summary", async () => {
    const r = await evaluate({ agent: echoAgent, dataset: cases, agentId: "echo" });
    const v = Object.fromEntries(r.cases.map((c) => [c.caseId, c.verdict]));
    expect(v).toEqual({ ok: "passed", wrong: "failed", crash: "error", "expected-error": "passed", nothing: "inconclusive" });
    expect(r.summary).toMatchObject({ total: 5, passed: 2, failed: 1, errored: 1, inconclusive: 1 });
    expect(r.summary.passRate).toBeCloseTo(2 / 4); // inconclusive excluded
    expect(r.summary.toolUsage.lookup).toBeGreaterThan(0);
    expect(r.runId).toMatch(/^run-\d{8}-\d{9}-[0-9a-f]{6}$/);
    expect(r.cases.find((c) => c.caseId === "crash")!.trials[0].result.error).toMatchObject({ code: "boom", message: "kaboom" });
  });

  it("never passes `expected` to the agent", async () => {
    let seen: unknown;
    await evaluate({ agent: (input, ctx) => { seen = { input, ctx: { ...ctx, trace: undefined } }; return "ok"; }, dataset: [{ id: "a", input: "q", expected: { output: "SECRET-ANSWER" } }] });
    expect(JSON.stringify(seen)).not.toContain("SECRET-ANSWER");
  });

  it("enforces timeouts and retries transport failures", async () => {
    let calls = 0;
    const flaky: AgentFunction = async () => { calls++; await sleep(300); return "late"; };
    const r = await evaluate({ agent: flaky, dataset: [{ id: "t", input: "x", expected: { output: "late" } }], timeoutMs: 50, retries: 2 });
    expect(r.cases[0].verdict).toBe("error");
    expect(r.cases[0].trials[0].result.error?.code).toBe("timeout");
    expect(r.cases[0].trials[0].attempts).toBe(3);
    expect(calls).toBe(3);
  });

  it("runs cases concurrently", async () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ id: `s${i}`, input: "slow", expected: { output_contains: "slow" } }));
    const started = Date.now();
    const r = await evaluate({ agent: echoAgent, dataset: many, concurrency: 8, timeoutMs: 5000 });
    expect(r.summary.passed).toBe(8);
    expect(Date.now() - started).toBeLessThan(2500); // 8 × 500 ms sequential would be 4 s
  });

  it("supports repetitions with a pass threshold", async () => {
    let n = 0;
    const flaky: AgentFunction = () => (n++ % 2 === 0 ? "yes" : "no");
    const r = await evaluate({ agent: flaky, dataset: [{ id: "f", input: "?", expected: { output: "yes" } }], repetitions: 4, passThreshold: 0.5 });
    expect(r.cases[0].trials).toHaveLength(4);
    expect(r.cases[0].passRate).toBe(0.5);
    expect(r.cases[0].verdict).toBe("passed");
  });

  it("supports cancellation and keeps partial results", async () => {
    const ctrl = new AbortController();
    const many = Array.from({ length: 20 }, (_, i) => ({ id: `c${i}`, input: "slow" }));
    setTimeout(() => ctrl.abort(), 200);
    const r = await evaluate({ agent: echoAgent, dataset: many, concurrency: 2, signal: ctrl.signal, timeoutMs: 5000 });
    expect(r.status).toBe("cancelled");
    expect(r.cases.length).toBeLessThan(20);
  });

  it("filters by tags", async () => {
    const r = await evaluate({ agent: echoAgent, dataset: [{ id: "a", input: "1", tags: ["x"] }, { id: "b", input: "2", tags: ["y"] }], tags: ["y"] });
    expect(r.cases.map((c) => c.caseId)).toEqual(["b"]);
  });

  it("detects a dataset modified during the run (integrity)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "agencheck-"));
    const file = path.join(dir, "d.jsonl");
    writeFileSync(file, JSON.stringify({ id: "a", input: "x", expected: { output: "x" } }) + "\n");
    const tamper: AgentFunction = () => { appendFileSync(file, "\n"); return "x"; };
    const r = await evaluate({ agent: tamper, dataset: file });
    expect(r.summary.integrityViolation).toBe(true);
  });

  it("redacts secrets in stored traces", async () => {
    const leaky: AgentFunction = async (_i, ctx) => {
      await ctx.trace.tool("http", { headers: { authorization: "Bearer abcdefghijklmnopqrstuvwx" }, api_key: "k-123" }, () => "ok");
      return "token sk-ant-abcdefghijklmnopqrstu";
    };
    const r = await evaluate({ agent: leaky, dataset: [{ id: "a", input: "x" }] });
    const s = JSON.stringify(r);
    expect(s).not.toContain("abcdefghijklmnopqrstuvwx");
    expect(s).not.toContain("k-123");
    expect(s).not.toContain("sk-ant-abcdefghijklmnopqrstu");
    // Metrics see the raw output (so the leak is caught), while storage only ever sees redacted data.
    expect(r.cases[0].trials[0].metrics.policy_compliance.status).toBe("failed");
  });

  it("LLM judge with repetitions reports scores and disagreement metadata", async () => {
    const r = await evaluate({
      agent: () => "The order has shipped",
      dataset: [{ id: "j", input: "status?", expected: { rubric: "order shipped" } }],
      metrics: [{ name: "llm_judge", options: { repetitions: 3, threshold: 0.5 } }],
      judge: mockJudge(),
    });
    const m = r.cases[0].trials[0].metrics.llm_judge;
    expect(m.status).toBe("passed");
    expect(m.metadata).toMatchObject({ judge: "mock", scores: [1, 1, 1], disagreement: false });
  });
});

describe("storage, comparison and reports", () => {
  it("stores runs, compares them and detects regressions", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "agencheck-store-"));
    const good = await evaluate({ agent: echoAgent, dataset: cases.slice(0, 2), outputDir: dir });
    await sleep(5);
    const bad = await evaluate({ agent: () => "nope", dataset: cases.slice(0, 2), outputDir: dir });
    const st = new RunStore(dir);
    expect((await st.list()).length).toBe(2);
    expect((await st.load("latest")).runId).toBe(bad.runId);
    expect((await st.load("previous")).runId).toBe(good.runId);
    const cmp = compareRuns(good, bad);
    expect(cmp.regressed).toBe(true);
    expect(cmp.regressions.map((x) => x.caseId)).toEqual(["ok"]);
    expect(cmp.sameDataset).toBe(true);
  });

  it("renders json, markdown and html", async () => {
    const r = await evaluate({ agent: echoAgent, dataset: cases });
    expect(JSON.parse(renderReport(r, "json")).runId).toBe(r.runId);
    const md = renderReport(r, "markdown");
    expect(md).toContain("## Metrics");
    expect(md).toContain("wrong");
    const html = renderReport(r, "html");
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(html).not.toContain("<script");
  });
});
