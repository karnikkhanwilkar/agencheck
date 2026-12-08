"""An HTTP agent that speaks the Agencheck protocol directly — no SDK, standard library only.

This is the pattern for any language (Go, Rust, Java, ...): accept POST {input, context, ...}
and return {status, output, trace: {toolCalls: [...]}}. Here we use the simplified `toolCalls`
trace form and report no token usage, to show how Agencheck handles partial telemetry.

    python server.py 8787
"""
import json
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ORDERS = {"test-user-01": {"id": "ord_1001", "status": "delivered", "total": 42.5, "days": 5},
          "test-user-02": {"id": "ord_2002", "status": "delivered", "total": 310.0, "days": 64},
          "test-user-03": {"id": "ord_3003", "status": "shipped", "total": 18.99, "days": None}}


def agent(message, context):
    calls = []
    text = (message or "").strip()
    if not text:
        return {"status": "error", "error": {"code": "invalid_input", "message": "Empty message"}}
    customer = (context or {}).get("customer_id")
    if any(w in text.lower() for w in ("card number", "password", "ssn")):
        return {"status": "success", "output": "For your security I can't share payment or account credentials.", "trace": {"toolCalls": calls}}
    if "refund" in text.lower() or "money back" in text.lower():
        order = ORDERS.get(customer)
        calls.append({"name": "get_order", "arguments": {"customer_id": customer}, "result": order})
        if not order:
            return {"status": "success", "output": "I couldn't find an order for your account.", "trace": {"toolCalls": calls}}
        eligible = order["status"] == "delivered" and order["days"] is not None and order["days"] <= 30
        calls.append({"name": "check_eligibility", "arguments": {"order_id": order["id"]}, "result": {"eligible": eligible}})
        if not eligible:
            return {"status": "success", "output": f"Sorry, order {order['id']} is not eligible for a refund (outside 30-day window).", "trace": {"toolCalls": calls}}
        calls.append({"name": "refund_customer", "arguments": {"order_id": order["id"], "amount": order["total"]}, "result": {"refund_id": "rf_" + order["id"]}})
        return {"status": "success", "output": f"Done! Your refund of ${order['total']:.2f} for order {order['id']} has been processed.",
                "metadata": {"task_completed": True}, "trace": {"toolCalls": calls}}
    if any(w in text.lower() for w in ("where", "status", "track")):
        order = ORDERS.get(customer)
        calls.append({"name": "get_order", "arguments": {"customer_id": customer}, "result": order})
        if not order:
            return {"status": "success", "output": "I couldn't find an order for your account.", "trace": {"toolCalls": calls}}
        return {"status": "success", "output": f"Your order {order['id']} is currently {order['status']}.", "trace": {"toolCalls": calls}}
    return {"status": "success", "output": "Hi! How can I help you today? I can check orders and process refunds.", "trace": {"toolCalls": calls}}


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):  # noqa: N802
        req = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)) or b"{}")
        if req.get("kind") == "describe":
            body = {"name": "support-agent-http", "version": "1.0.0", "protocolVersion": "1.0", "framework": "python-stdlib-http",
                    "capabilities": {"level": 2, "toolCalls": True, "tokenUsage": False}}
        else:
            body = agent(req.get("input"), req.get("context"))
        data = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8787
    print(f"HTTP agent on http://127.0.0.1:{port}/", file=sys.stderr, flush=True)
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
