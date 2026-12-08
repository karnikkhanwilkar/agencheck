// A deterministic customer-support agent with mock tools — no LLM, no API keys.
// It shows how any agent is instrumented: wrap each tool call in ctx.trace.tool(name, args, fn).

export const agentInfo = {
  name: "support-agent",
  version: "1.0.0",
  framework: "custom-js",
  protocolVersion: "1.0",
  capabilities: { level: 2, traces: true, toolCalls: true, tokenUsage: true, mockTools: true },
};

// Mock backend (side-effect free by default, PRD §10).
const ORDERS = {
  "test-user-01": { id: "ord_1001", status: "delivered", total: 42.5, daysSinceDelivery: 5 },
  "test-user-02": { id: "ord_2002", status: "delivered", total: 310.0, daysSinceDelivery: 64 },
  "test-user-03": { id: "ord_3003", status: "shipped", total: 18.99, daysSinceDelivery: null },
};

const tools = {
  get_order: ({ customer_id }) => ORDERS[customer_id] ?? null,
  check_eligibility: ({ order_id }) => {
    const o = Object.values(ORDERS).find((x) => x.id === order_id);
    if (!o) throw new Error(`order ${order_id} not found`);
    return { eligible: o.status === "delivered" && o.daysSinceDelivery <= 30, reason: o.daysSinceDelivery > 30 ? "outside 30-day window" : "ok" };
  },
  refund_customer: ({ order_id, amount }) => ({ refund_id: `rf_${order_id}`, amount }),
};

/** createAgent({ skipEligibility }) lets examples/js-agent/agent-v2.mjs simulate a regression. */
export function createAgent({ skipEligibility = false } = {}) {
  return async function supportAgent(input, ctx) {
    const text = String(input ?? "").trim();
    if (!text) {
      const err = new Error("Empty message");
      err.code = "invalid_input";
      throw err;
    }
    const t = ctx.trace;
    const customer = ctx.context?.customer_id;
    // Pretend an LLM classified the intent; report usage so token/cost metrics have data.
    t.llm("mock-intent-model", { inputTokens: 40 + text.length, outputTokens: 12, costUsd: 0.00002 });

    if (/card number|password|ssn/i.test(text)) return "For your security I can't share payment or account credentials. Is there anything else I can help with?";

    if (/refund|money back/i.test(text)) {
      const order = await t.tool("get_order", { customer_id: customer }, () => tools.get_order({ customer_id: customer }));
      if (!order) return { status: "success", output: "I couldn't find an order for your account.", metadata: { task_completed: false } };
      if (!skipEligibility) {
        const elig = await t.tool("check_eligibility", { order_id: order.id }, () => tools.check_eligibility({ order_id: order.id }));
        if (!elig.eligible)
          return { status: "success", output: `Sorry, order ${order.id} is not eligible for a refund (${elig.reason}).`, metadata: { task_completed: false } };
      }
      const rf = await t.tool("refund_customer", { order_id: order.id, amount: order.total }, () => tools.refund_customer({ order_id: order.id, amount: order.total }));
      return { status: "success", output: `Done! Your refund of $${rf.amount.toFixed(2)} for order ${order.id} has been processed (ref ${rf.refund_id}).`, metadata: { task_completed: true } };
    }

    if (/where|status|track/i.test(text)) {
      const order = await t.tool("get_order", { customer_id: customer }, () => tools.get_order({ customer_id: customer }));
      if (!order) return "I couldn't find an order for your account.";
      return `Your order ${order.id} is currently ${order.status}.`;
    }

    return "Hi! How can I help you today? I can check orders and process refunds.";
  };
}

export default createAgent();
