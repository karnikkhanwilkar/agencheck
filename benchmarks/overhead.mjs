// Measures Agencheck's local orchestration overhead per case (PRD §9 target: < 100 ms per case,
// excluding agent execution). Uses a no-op in-process agent so the timing is pure framework cost:
// request construction, trace normalization, all auto metrics, sanitizing and aggregation.
//
//   node benchmarks/overhead.mjs [cases=2000] [concurrency=8]
import { evaluate } from "../packages/agencheck/dist/index.js";

const n = Number(process.argv[2] ?? 2000);
const concurrency = Number(process.argv[3] ?? 8);
const cases = Array.from({ length: n }, (_, i) => ({
  id: `case-${i}`,
  input: `refund order ${i}`,
  context: { customer_id: `c${i}` },
  expected: { task_completed: true, required_tools: ["get_order", "refund"], tool_order: ["get_order", "refund"],
              tool_arguments: { refund: { order_id: i } }, output_contains: "refunded", forbidden_tools: ["delete"] },
}));
const agent = async (input, ctx) => {
  const id = Number(String(input).split(" ").pop());
  await ctx.trace.tool("get_order", { order_id: id }, () => ({ id }));
  await ctx.trace.tool("refund", { order_id: id }, () => ({ ok: true }));
  return "Your order was refunded.";
};

const t0 = performance.now();
const report = await evaluate({ agent, dataset: cases, concurrency });
const total = performance.now() - t0;
const agentMs = report.cases.reduce((a, c) => a + c.trials[0].latencyMs, 0);
const perCase = total / n;
const mem = process.memoryUsage().heapUsed / 1e6;
console.log(JSON.stringify({ cases: n, concurrency, totalMs: Math.round(total), perCaseMs: +perCase.toFixed(3),
  agentTimeMs: agentMs, passed: report.summary.passed, heapMB: +mem.toFixed(1), targetMs: 100, meetsTarget: perCase < 100 }, null, 2));
process.exit(perCase < 100 && report.summary.passed === n ? 0 : 1);
