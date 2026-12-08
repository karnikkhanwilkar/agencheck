import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from agencheck.engine import (BUILTIN, Metric, compare_runs, create_adapter, evaluate, load_run, render_markdown,  # noqa: E402
                              subprocess_adapter)
from agencheck.engine.runner import ExecutionNotAuthorized  # noqa: E402

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
DATASET = os.path.join(REPO, "examples", "datasets", "refunds.jsonl")
NODE_CLI = os.path.join(REPO, "packages", "agencheck", "dist", "cli", "index.js")


def echo(message, ctx):
    if message == "boom":
        raise RuntimeError("kaboom")
    if message == "slow":
        time.sleep(0.4)
    ctx.trace.tool("lookup", {"q": message}, lambda: {"hit": True})
    return f"echo: {message}"


CASES = [
    {"id": "ok", "input": "hello", "expected": {"output_contains": "hello", "required_tools": ["lookup"]}},
    {"id": "wrong", "input": "bye", "expected": {"output_contains": "hello"}},
    {"id": "crash", "input": "boom", "expected": {"output_contains": "x"}},
    {"id": "expected-error", "input": "boom", "expected": {"status": "error"}},
    {"id": "nothing", "input": "x", "metrics": ["token_usage"]},
]


class EngineTests(unittest.TestCase):
    def test_verdicts_and_summary(self):
        r = evaluate(echo, CASES, agent_id="echo")
        self.assertEqual({c["caseId"]: c["verdict"] for c in r["cases"]},
                         {"ok": "passed", "wrong": "failed", "crash": "error", "expected-error": "passed", "nothing": "inconclusive"})
        self.assertEqual(r["summary"]["passRate"], 0.5)
        self.assertRegex(r["runId"], r"^run-\d{8}-\d{9}-[0-9a-f]{6}$")
        self.assertIn("## Metrics", render_markdown(r))

    def test_agent_never_sees_expected(self):
        seen = []
        evaluate(lambda m, c: seen.append(json.dumps({"m": m, "ctx": c.context, "meta": c.metadata})) or "ok",
                 [{"id": "a", "input": "q", "expected": {"output": "SECRET-ANSWER"}}])
        self.assertNotIn("SECRET-ANSWER", seen[0])

    def test_timeout_retries_concurrency_repetitions(self):
        r = evaluate(echo, [{"id": "t", "input": "slow"}], timeout_ms=100, retries=1)
        self.assertEqual(r["cases"][0]["trials"][0]["result"]["error"]["code"], "timeout")
        self.assertEqual(r["cases"][0]["trials"][0]["attempts"], 2)
        t0 = time.time()
        r = evaluate(echo, [{"id": f"s{i}", "input": "slow", "expected": {"output_contains": "slow"}} for i in range(6)], concurrency=6, timeout_ms=5000)
        self.assertEqual(r["summary"]["passed"], 6)
        self.assertLess(time.time() - t0, 2.0)
        n = [0]

        def flaky(m, c):
            n[0] += 1
            return "yes" if n[0] % 2 else "no"
        r = evaluate(flaky, [{"id": "f", "input": "?", "expected": {"output": "yes"}}], repetitions=4, pass_threshold=0.5)
        self.assertEqual((r["cases"][0]["passRate"], r["cases"][0]["verdict"]), (0.5, "passed"))

    def test_cancellation(self):
        ev = threading.Event()
        threading.Timer(0.3, ev.set).start()
        r = evaluate(echo, [{"id": f"c{i}", "input": "slow"} for i in range(20)], concurrency=1, cancel=ev, timeout_ms=5000)
        self.assertEqual(r["status"], "cancelled")
        self.assertLess(len(r["cases"]), 20)

    def test_custom_metric_and_redaction(self):
        polite = Metric("polite", lambda ctx: {"status": "passed" if "please" in str(ctx.result.get("output")) else "failed", "score": 1})
        r = evaluate(lambda m, c: "please wait, key sk-ant-abcdefghijklmnopqrstu", [{"id": "a", "input": "x"}], metrics=["polite", "policy_compliance"], custom_metrics=[polite])
        t = r["cases"][0]["trials"][0]
        self.assertEqual(t["metrics"]["polite"]["status"], "passed")
        self.assertEqual(t["metrics"]["policy_compliance"]["status"], "failed")
        self.assertNotIn("sk-ant-abcdefghijklmnopqrstu", json.dumps(r))

    def test_authorization_and_env_scrubbing(self):
        with self.assertRaises(ExecutionNotAuthorized):
            create_adapter("x", {"type": "subprocess", "command": ["python", "-c", "1"]}, REPO)
        os.environ["SUPER_SECRET_TOKEN"] = "leak-me"
        try:
            a = subprocess_adapter([sys.executable, "-c", "import os,json,sys;sys.stdin.read();print(json.dumps({'status':'success','output':os.environ.get('SUPER_SECRET_TOKEN','clean')}))"])
            self.assertEqual(a({"input": "x"}, 10)["output"], "clean")
        finally:
            del os.environ["SUPER_SECRET_TOKEN"]

    def test_storage_compare(self):
        with tempfile.TemporaryDirectory() as d:
            good = evaluate(echo, CASES[:2], output_dir=d)
            time.sleep(0.01)
            bad = evaluate(lambda m, c: "nope", CASES[:2], output_dir=d)
            self.assertEqual(load_run(d, "latest")["runId"], bad["runId"])
            cmp = compare_runs(good, bad)
            self.assertTrue(cmp["regressed"])
            self.assertEqual([x["caseId"] for x in cmp["regressions"]], ["ok"])

    def test_integrity_violation(self):
        with tempfile.TemporaryDirectory() as d:
            f = os.path.join(d, "d.jsonl")
            with open(f, "w") as fh:
                fh.write(json.dumps({"id": "a", "input": "x"}) + "\n")

            def tamper(m, c):
                with open(f, "a") as fh:
                    fh.write("\n")
                return "x"
            self.assertTrue(evaluate(tamper, f)["summary"]["integrityViolation"])


class IsolationTests(unittest.TestCase):
    def test_isolate_kills_hung_function(self):
        sys.path.insert(0, os.path.dirname(__file__))
        from _agents import hang_or_echo
        t0 = time.time()
        r = evaluate(hang_or_echo, [{"id": "loop", "input": "hang"}, {"id": "after", "input": "x", "expected": {"output": "ok:x"}}],
                     timeout_ms=3000, isolate=True)
        self.assertEqual([c["verdict"] for c in r["cases"]], ["error", "passed"])
        self.assertEqual(r["cases"][0]["trials"][0]["result"]["error"]["code"], "timeout")
        self.assertLess(time.time() - t0, 20)

    def test_python_agent_type_runs_in_a_separate_process(self):
        a = create_adapter("p", {"type": "python", "path": "examples/python-agent/agent.py:support_agent", "trusted": True}, REPO)
        out = a({"input": "Where is my order?", "context": {"customer_id": "test-user-03"}}, 30)
        self.assertIn("shipped", out["output"])
        self.assertTrue(any(e["type"] == "tool_called" for e in out["trace"]["events"]))

    @unittest.skipUnless(shutil.which("docker") and subprocess.run(["docker", "image", "inspect", "node:22-trixie-slim"], capture_output=True).returncode == 0, "docker image missing")
    def test_warm_docker_setup_excluded_and_cleaned_up(self):
        ps = lambda: len(subprocess.run(["docker", "ps", "-aq", "--filter", "name=agencheck-"], capture_output=True, text=True).stdout.split())  # noqa: E731
        before = ps()
        cfg = json.load(open(os.path.join(REPO, "agencheck.config.json"), encoding="utf-8"))
        a = create_adapter("sb", cfg["agents"]["support-sandboxed"], REPO)
        r = evaluate(a, [{"id": "s", "input": "Where is my order?", "context": {"customer_id": "test-user-03"}, "expected": {"output_contains": "shipped"}}], timeout_ms=60000)
        self.assertEqual(r["cases"][0]["verdict"], "passed")
        self.assertGreater(r["setupMs"], 0)
        self.assertEqual(ps(), before)


@unittest.skipUnless(shutil.which("node") and os.path.exists(NODE_CLI), "Node CLI not built")
class CrossLanguageParityTest(unittest.TestCase):
    """The TypeScript and Python engines must agree on every verdict, metric status and score."""

    def test_same_results_as_typescript_engine(self):
        ts = json.loads(subprocess.run(["node", NODE_CLI, "run", "--agent", "support-js", "--dataset", "refunds", "--json"],
                                       cwd=REPO, capture_output=True, text=True, encoding="utf-8").stdout)
        cfg = json.load(open(os.path.join(REPO, "agencheck.config.json"), encoding="utf-8"))
        py = evaluate(create_adapter("support-js", cfg["agents"]["support-js"], REPO), DATASET, agent_id="support-js",
                      judge="mock", concurrency=4)

        def shape(r):
            out = {}
            for c in r["cases"]:
                t = c["trials"][0]
                out[c["caseId"]] = (c["verdict"], {n: (m["status"], round(m.get("score", -1), 6)) for n, m in t["metrics"].items() if n != "latency"})
            return out
        self.assertEqual(shape(ts), shape(py))
        for k in ("total", "passed", "failed", "inconclusive", "errored", "passRate", "toolUsage"):
            self.assertEqual(ts["summary"][k], py["summary"][k], k)


if __name__ == "__main__":
    unittest.main()
