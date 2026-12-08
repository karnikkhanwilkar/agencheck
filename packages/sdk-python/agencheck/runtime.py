"""Expose a Python agent over the subprocess (stdio) or HTTP transport of the Agencheck protocol."""
from __future__ import annotations

import json
import sys
import traceback
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable, Dict, Optional

from .protocol import PROTOCOL_VERSION, AgentInfo, AgentRequest, AgentResult, error_result, validate_result
from .tracer import Tracer


@dataclass
class AgentContext:
    trace: Tracer = field(default_factory=Tracer)
    session_id: Optional[str] = None
    context: Dict[str, Any] = field(default_factory=dict)
    metadata: Dict[str, Any] = field(default_factory=dict)


AgentFn = Callable[[Any, AgentContext], Any]


def _jsonable(v: Any) -> Any:
    return json.loads(json.dumps(v, default=str))


def handle_request(agent: AgentFn, request: Dict[str, Any], info: Optional[AgentInfo] = None) -> Dict[str, Any]:
    """Runs one protocol request through a Python callable and returns a protocol response."""
    if request.get("kind") == "describe":
        base: AgentInfo = {"name": getattr(agent, "__name__", "python-agent"), "protocolVersion": PROTOCOL_VERSION, "framework": "python"}
        base.update(info or {})
        return dict(base)
    ctx = AgentContext(session_id=request.get("sessionId"), context=request.get("context") or {}, metadata=request.get("metadata") or {})
    try:
        out = agent(request.get("input"), ctx)
    except Exception as exc:
        res = error_result(getattr(exc, "code", None) or "agent_exception", str(exc), {"traceback": traceback.format_exc(limit=5)})
        if ctx.trace.events:
            res["trace"] = ctx.trace.to_trace()
        return _jsonable(res)
    if isinstance(out, dict) and out.get("status") in ("success", "error"):
        result: AgentResult = out  # type: ignore[assignment]
        problems = validate_result(result)
        if problems:
            result = error_result("protocol_violation", "; ".join(problems))
    else:
        result = {"status": "success", "output": out}
    if "trace" not in result and ctx.trace.events:
        result["trace"] = ctx.trace.to_trace()
    if "usage" not in result and ctx.trace.usage:
        result["usage"] = ctx.trace.usage
    return _jsonable(result)


def run_stdio(agent: AgentFn, info: Optional[AgentInfo] = None) -> None:
    """Subprocess transport: read one request from stdin, write one result to stdout.

    Use ``print(..., file=sys.stderr)`` for logs — stdout carries the protocol.
    """
    raw = sys.stdin.read()
    try:
        request = json.loads(raw) if raw.strip() else {}
    except json.JSONDecodeError as exc:
        response: Dict[str, Any] = dict(error_result("invalid_request", f"stdin was not JSON: {exc}"))
    else:
        response = handle_request(agent, request, info)
    sys.stdout.write(json.dumps(response) + "\n")
    sys.stdout.flush()


def serve_http(agent: AgentFn, host: str = "127.0.0.1", port: int = 8787, info: Optional[AgentInfo] = None) -> ThreadingHTTPServer:
    """HTTP transport: POST <url> with an AgentRequest, receive an AgentResult. Blocks until interrupted."""

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:  # noqa: N802
            length = int(self.headers.get("content-length") or 0)
            try:
                request = json.loads(self.rfile.read(length) or b"{}")
                body = handle_request(agent, request, info)
                code = 200
            except json.JSONDecodeError as exc:
                body, code = dict(error_result("invalid_request", str(exc))), 400
            data = json.dumps(body).encode()
            self.send_response(code)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, fmt: str, *args: Any) -> None:
            sys.stderr.write("agencheck-http: " + fmt % args + "\n")

    server = ThreadingHTTPServer((host, port), Handler)
    return server


def agent(info: Optional[AgentInfo] = None) -> Callable[[AgentFn], AgentFn]:
    """Decorator that attaches capability info: ``@agent({"name": "support", "capabilities": {"level": 2}})``."""

    def wrap(fn: AgentFn) -> AgentFn:
        setattr(fn, "__agencheck_info__", info or {})
        return fn

    return wrap


def main(fn: AgentFn) -> None:
    """Entry point helper: ``if __name__ == "__main__": agencheck.main(my_agent)``.

    ``python agent.py`` → stdio transport; ``python agent.py --serve [port]`` → HTTP transport.
    """
    info = getattr(fn, "__agencheck_info__", None)
    if "--serve" in sys.argv:
        idx = sys.argv.index("--serve")
        port = int(sys.argv[idx + 1]) if len(sys.argv) > idx + 1 else 8787
        server = serve_http(fn, port=port, info=info)
        print(f"agencheck agent listening on http://127.0.0.1:{port}", file=sys.stderr)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
    else:
        run_stdio(fn, info)
