"""Agencheck Universal Agent Protocol v1.0 — Python binding (mirrors packages/protocol/schemas)."""
from __future__ import annotations

from typing import Any, Dict, List, Literal, Optional, TypedDict

PROTOCOL_VERSION = "1.0"

TRACE_EVENT_TYPES = (
    "agent_started", "agent_completed", "llm_request", "llm_response", "tool_called", "tool_completed",
    "tool_failed", "agent_handoff", "memory_read", "memory_write", "exception", "custom",
)


class AgentRequest(TypedDict, total=False):
    protocolVersion: str
    kind: Literal["execute", "describe"]
    input: Any
    sessionId: str
    context: Dict[str, Any]
    metadata: Dict[str, Any]


class TokenUsage(TypedDict, total=False):
    inputTokens: int
    outputTokens: int
    totalTokens: int
    costUsd: float
    model: str


class AgentError(TypedDict, total=False):
    code: str
    message: str
    details: Any


class TraceEvent(TypedDict, total=False):
    id: str
    type: str
    timestamp: str
    parentId: str
    name: str
    data: Dict[str, Any]


class AgentTrace(TypedDict, total=False):
    events: List[TraceEvent]


class AgentResult(TypedDict, total=False):
    status: Literal["success", "error"]
    output: Any
    error: AgentError
    trace: AgentTrace
    usage: TokenUsage
    metadata: Dict[str, Any]


class AgentInfo(TypedDict, total=False):
    name: str
    version: str
    protocolVersion: str
    framework: str
    description: str
    capabilities: Dict[str, Any]


def validate_result(result: Any) -> List[str]:
    """Returns protocol issues for an AgentResult (empty list = valid)."""
    issues: List[str] = []
    if not isinstance(result, dict):
        return ["result must be a JSON object"]
    if result.get("status") not in ("success", "error"):
        issues.append('status must be "success" or "error"')
    if result.get("status") == "error":
        err = result.get("error")
        if not isinstance(err, dict) or not isinstance(err.get("code"), str) or not isinstance(err.get("message"), str):
            issues.append("error results need error.code and error.message")
    trace = result.get("trace")
    if trace is not None:
        for i, e in enumerate(trace.get("events", []) if isinstance(trace, dict) else []):
            if e.get("type") not in TRACE_EVENT_TYPES:
                issues.append(f"trace.events[{i}].type is not a known event type")
    return issues


def error_result(code: str, message: str, details: Optional[Any] = None) -> AgentResult:
    err: AgentError = {"code": code, "message": message}
    if details is not None:
        err["details"] = details
    return {"status": "error", "error": err}
