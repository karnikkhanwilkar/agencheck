"""Agencheck Python SDK — expose any Python agent to the universal agent evaluation protocol."""
from .protocol import PROTOCOL_VERSION, AgentInfo, AgentRequest, AgentResult, error_result, validate_result
from .tracer import Tracer
from .runtime import AgentContext, agent, handle_request, main, run_stdio, serve_http
from . import dataset
from .engine import evaluate, Metric

__version__ = "0.2.1"
__all__ = [
    "PROTOCOL_VERSION", "AgentInfo", "AgentRequest", "AgentResult", "AgentContext", "Tracer",
    "agent", "handle_request", "main", "run_stdio", "serve_http", "error_result", "validate_result", "dataset", "evaluate", "Metric",
]
