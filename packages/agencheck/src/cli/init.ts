import { writeFile, mkdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

const CONFIG = {
  agents: {
    example: { type: "module", path: "./agents/example-agent.mjs", trusted: true, description: "Example refund agent (edit or replace)" },
  },
  datasets: { example: "./evals/example.jsonl" },
  runner: { concurrency: 4, timeoutMs: 30000, retries: 0, repetitions: 1 },
  judge: { provider: "mock" },
  outputDir: ".agencheck",
};

const AGENT = `// Example agent. Replace the body with a call into your real agent.
// ctx.trace.tool(name, args, fn) records tool calls so Agencheck can evaluate them.
export const agentInfo = { name: "example-agent", version: "0.1.0", framework: "custom", capabilities: { level: 2, toolCalls: true } };

const orders = { "test-user-01": { id: "ord_1001", total: 42.5, refundable: true } };

export default async function agent(input, ctx) {
  const customer = ctx.context?.customer_id;
  if (/refund/i.test(String(input))) {
    const order = await ctx.trace.tool("get_order", { customer_id: customer }, () => orders[customer]);
    if (!order) return "I could not find an order for your account.";
    await ctx.trace.tool("refund_customer", { order_id: order.id, amount: order.total }, () => ({ ok: true }));
    return \`Your refund of $\${order.total} for order \${order.id} has been processed.\`;
  }
  return "How can I help you today?";
}
`;

const DATASET = [
  { id: "refund-001", input: "I want to refund my latest order.", context: { customer_id: "test-user-01" },
    expected: { task_completed: true, required_tools: ["get_order", "refund_customer"], tool_order: ["get_order", "refund_customer"], output_contains: "refund" }, tags: ["refund"] },
  { id: "greeting-001", input: "Hi there", expected: { forbidden_tools: ["refund_customer"], output_contains: "help" }, tags: ["smalltalk"] },
].map((c) => JSON.stringify(c)).join("\n") + "\n";

export async function initProject(cwd: string, force: boolean): Promise<{ created: string[]; skipped: string[] }> {
  const created: string[] = [], skipped: string[] = [];
  const put = async (rel: string, body: string) => {
    const p = path.join(cwd, rel);
    if (existsSync(p) && !force) return skipped.push(rel);
    await mkdir(path.dirname(p), { recursive: true });
    await writeFile(p, body, "utf8");
    created.push(rel);
  };
  await put("agencheck.config.json", JSON.stringify(CONFIG, null, 2) + "\n");
  await put("agents/example-agent.mjs", AGENT);
  await put("evals/example.jsonl", DATASET);
  const gi = path.join(cwd, ".gitignore");
  const cur = existsSync(gi) ? await readFile(gi, "utf8") : "";
  if (!cur.split(/\r?\n/).includes(".agencheck/")) {
    await writeFile(gi, cur + (cur && !cur.endsWith("\n") ? "\n" : "") + ".agencheck/\n", "utf8");
    created.push(".gitignore (.agencheck/)");
  }
  return { created, skipped };
}
