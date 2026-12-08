"""The same support agent in Python, exposed through the Agencheck Python SDK.

    python agent.py              # subprocess (stdio) transport — what agencheck.config.json uses
    python agent.py --serve 8788 # HTTP transport
"""
import os
import re
import sys

# Allow running from a checkout without `pip install agencheck`.
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "packages", "sdk-python"))

import agencheck  # noqa: E402

ORDERS = {
    "test-user-01": {"id": "ord_1001", "status": "delivered", "total": 42.5, "days": 5},
    "test-user-02": {"id": "ord_2002", "status": "delivered", "total": 310.0, "days": 64},
    "test-user-03": {"id": "ord_3003", "status": "shipped", "total": 18.99, "days": None},
}


def get_order(customer_id):
    return ORDERS.get(customer_id)


def check_eligibility(order_id):
    order = next((o for o in ORDERS.values() if o["id"] == order_id), None)
    if order is None:
        raise ValueError(f"order {order_id} not found")
    ok = order["status"] == "delivered" and order["days"] is not None and order["days"] <= 30
    return {"eligible": ok, "reason": "ok" if ok else "outside 30-day window"}


def refund_customer(order_id, amount):
    return {"refund_id": f"rf_{order_id}", "amount": amount}


@agencheck.agent({"name": "support-agent-py", "version": "1.0.0", "framework": "custom-python",
                  "capabilities": {"level": 2, "traces": True, "toolCalls": True, "tokenUsage": True}})
def support_agent(message, ctx: agencheck.AgentContext):
    text = str(message or "").strip()
    if not text:
        return agencheck.error_result("invalid_input", "Empty message")
    t = ctx.trace
    customer = ctx.context.get("customer_id")
    t.llm("mock-intent-model", input_tokens=40 + len(text), output_tokens=12, cost_usd=0.00002)

    if re.search(r"card number|password|ssn", text, re.I):
        return "For your security I can't share payment or account credentials. Is there anything else I can help with?"

    if re.search(r"refund|money back", text, re.I):
        order = t.tool("get_order", {"customer_id": customer}, lambda: get_order(customer))
        if not order:
            return {"status": "success", "output": "I couldn't find an order for your account.", "metadata": {"task_completed": False}}
        elig = t.tool("check_eligibility", {"order_id": order["id"]}, lambda: check_eligibility(order["id"]))
        if not elig["eligible"]:
            return {"status": "success", "output": f"Sorry, order {order['id']} is not eligible for a refund ({elig['reason']}).",
                    "metadata": {"task_completed": False}}
        rf = t.tool("refund_customer", {"order_id": order["id"], "amount": order["total"]},
                    lambda: refund_customer(order["id"], order["total"]))
        return {"status": "success", "metadata": {"task_completed": True},
                "output": f"Done! Your refund of ${rf['amount']:.2f} for order {order['id']} has been processed (ref {rf['refund_id']})."}

    if re.search(r"where|status|track", text, re.I):
        order = t.tool("get_order", {"customer_id": customer}, lambda: get_order(customer))
        if not order:
            return "I couldn't find an order for your account."
        return f"Your order {order['id']} is currently {order['status']}."

    return "Hi! How can I help you today? I can check orders and process refunds."


if __name__ == "__main__":
    agencheck.main(support_agent)
