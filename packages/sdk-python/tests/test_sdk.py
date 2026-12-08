import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.request

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

import agencheck  # noqa: E402
from agencheck import dataset  # noqa: E402

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))


def sample_agent(message, ctx):
    if message == "boom":
        raise RuntimeError("exploded")
    found = ctx.trace.tool("lookup", {"q": message}, lambda: {"hit": True})
    ctx.trace.llm("m", input_tokens=10, output_tokens=5)
    return f"answer for {message} ({found['hit']})"


class HandleRequestTests(unittest.TestCase):
    def test_success_with_trace_and_usage(self):
        r = agencheck.handle_request(sample_agent, {"input": "hi", "context": {"a": 1}})
        self.assertEqual(r["status"], "success")
        self.assertIn("answer for hi", r["output"])
        types = [e["type"] for e in r["trace"]["events"]]
        self.assertEqual(types, ["tool_called", "tool_completed", "llm_response"])
        self.assertEqual(r["usage"]["inputTokens"], 10)
        self.assertEqual(agencheck.validate_result(r), [])

    def test_exception_becomes_error_result(self):
        r = agencheck.handle_request(sample_agent, {"input": "boom"})
        self.assertEqual(r["status"], "error")
        self.assertEqual(r["error"]["message"], "exploded")

    def test_describe(self):
        info = agencheck.handle_request(sample_agent, {"kind": "describe"}, {"name": "x", "version": "2"})
        self.assertEqual(info["name"], "x")
        self.assertEqual(info["protocolVersion"], agencheck.PROTOCOL_VERSION)

    def test_invalid_result_is_flagged(self):
        r = agencheck.handle_request(lambda m, c: {"status": "error"}, {"input": "x"})
        self.assertEqual(r["error"]["code"], "protocol_violation")

    def test_failed_tool_is_recorded(self):
        def agent(m, ctx):
            def bad():
                raise ValueError("nope")
            try:
                ctx.trace.tool("t", {}, bad)
            except ValueError:
                pass
            return "recovered"
        r = agencheck.handle_request(agent, {"input": "x"})
        self.assertEqual([e["type"] for e in r["trace"]["events"]], ["tool_called", "tool_failed"])


class TransportTests(unittest.TestCase):
    def test_stdio_example_agent(self):
        req = {"input": "I want to refund my latest order.", "context": {"customer_id": "test-user-01"}}
        out = subprocess.run([sys.executable, os.path.join(REPO, "examples", "python-agent", "agent.py")],
                             input=json.dumps(req), capture_output=True, text=True, timeout=30)
        r = json.loads(out.stdout)
        self.assertEqual(r["status"], "success")
        tools = [e["data"]["tool"] for e in r["trace"]["events"] if e["type"] == "tool_called"]
        self.assertEqual(tools, ["get_order", "check_eligibility", "refund_customer"])

    def test_http_transport(self):
        server = agencheck.serve_http(sample_agent, port=0)
        port = server.server_address[1]
        t = threading.Thread(target=server.serve_forever, daemon=True)
        t.start()
        try:
            req = urllib.request.Request(f"http://127.0.0.1:{port}/", data=json.dumps({"input": "q"}).encode(),
                                         headers={"content-type": "application/json"})
            r = json.loads(urllib.request.urlopen(req, timeout=10).read())
            self.assertEqual(r["status"], "success")
        finally:
            server.shutdown()
            server.server_close()


class DatasetTests(unittest.TestCase):
    def test_roundtrip_and_validation(self):
        cases = [dataset.case("a", "hi", expected={"required_tools": ["t"]}, tags=["x"])]
        with tempfile.TemporaryDirectory() as d:
            p = dataset.write(os.path.join(d, "x.jsonl"), cases)
            self.assertEqual(dataset.load(p), cases)
        self.assertTrue(dataset.validate([{"id": "a", "input": 1}, {"id": "a", "input": 2}]))
        with self.assertRaises(ValueError):
            dataset.write("never.json", [{"id": "", "input": 1}])

    def test_reads_shared_example_dataset(self):
        self.assertEqual(len(dataset.load(os.path.join(REPO, "examples", "datasets", "refunds.jsonl"))), 9)


if __name__ == "__main__":
    unittest.main()
