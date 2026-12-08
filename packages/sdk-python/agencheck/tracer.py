"""Records protocol trace events from inside a Python agent."""
from __future__ import annotations

import contextlib
import datetime as _dt
import uuid
from typing import Any, Callable, Dict, Iterator, List, Optional, TypeVar

from .protocol import AgentTrace, TokenUsage, TraceEvent

T = TypeVar("T")


def _now() -> str:
    return _dt.datetime.now(_dt.timezone.utc).isoformat().replace("+00:00", "Z")


class Tracer:
    """Wrap tool calls with ``tool()`` (or the ``call`` context manager) so Agencheck can evaluate them."""

    def __init__(self) -> None:
        self.events: List[TraceEvent] = []
        self._usage: Optional[TokenUsage] = None

    def event(self, type: str, data: Optional[Dict[str, Any]] = None, name: Optional[str] = None, parent_id: Optional[str] = None) -> str:
        eid = str(uuid.uuid4())
        ev: TraceEvent = {"id": eid, "type": type, "timestamp": _now()}
        if data is not None:
            ev["data"] = data
        if name:
            ev["name"] = name
        if parent_id:
            ev["parentId"] = parent_id
        self.events.append(ev)
        return eid

    def tool(self, name: str, arguments: Any, fn: Callable[[], T]) -> T:
        call_id = str(uuid.uuid4())
        self.event("tool_called", {"tool": name, "callId": call_id, "arguments": arguments})
        try:
            result = fn()
        except Exception as exc:  # recorded, then re-raised to the agent
            self.event("tool_failed", {"tool": name, "callId": call_id, "error": str(exc)})
            raise
        self.event("tool_completed", {"tool": name, "callId": call_id, "result": result})
        return result

    @contextlib.contextmanager
    def call(self, name: str, arguments: Any) -> Iterator[Dict[str, Any]]:
        """``with trace.call("search", {"q": q}) as c: c["result"] = search(q)``"""
        call_id = str(uuid.uuid4())
        holder: Dict[str, Any] = {}
        self.event("tool_called", {"tool": name, "callId": call_id, "arguments": arguments})
        try:
            yield holder
        except Exception as exc:
            self.event("tool_failed", {"tool": name, "callId": call_id, "error": str(exc)})
            raise
        self.event("tool_completed", {"tool": name, "callId": call_id, "result": holder.get("result")})

    def llm(self, model: str, input_tokens: int = 0, output_tokens: int = 0, cost_usd: Optional[float] = None) -> None:
        usage: TokenUsage = {"inputTokens": input_tokens, "outputTokens": output_tokens}
        if cost_usd is not None:
            usage["costUsd"] = cost_usd
        self.event("llm_response", {"model": model, "usage": usage})
        u = self._usage or {"inputTokens": 0, "outputTokens": 0}
        u["inputTokens"] = u.get("inputTokens", 0) + input_tokens
        u["outputTokens"] = u.get("outputTokens", 0) + output_tokens
        if cost_usd is not None:
            u["costUsd"] = u.get("costUsd", 0.0) + cost_usd
        u["model"] = model
        self._usage = u

    def handoff(self, from_agent: str, to_agent: str) -> None:
        self.event("agent_handoff", {"from": from_agent, "to": to_agent})

    def memory(self, op: str, key: str, value: Any = None) -> None:
        self.event("memory_read" if op == "read" else "memory_write", {"key": key, "value": value})

    def to_trace(self) -> AgentTrace:
        return {"events": list(self.events)}

    @property
    def usage(self) -> Optional[TokenUsage]:
        return self._usage
