"""AutoGen (AgentChat ≥ 0.4) adapter.

    from agencheck.integrations import wrap_autogen
    agent = wrap_autogen(assistant_or_team)     # calls `await x.run(task=message)`

Reads TaskResult.messages: ToolCallRequestEvent (FunctionCall), ToolCallExecutionEvent
(FunctionExecutionResult, is_error), HandoffMessage, and models_usage on each message.
"""
from __future__ import annotations

import json
from typing import Any, Callable, Dict, Optional

from ..runtime import AgentContext
from .messages import attr, run_maybe_async


def _args(v: Any) -> Any:
    if isinstance(v, str):
        try:
            return json.loads(v)
        except ValueError:
            return v
    return v


def wrap_autogen(runner: Any, *, info: Optional[Dict[str, Any]] = None) -> Callable[[Any, AgentContext], Any]:
    def agent(message: Any, ctx: AgentContext) -> Any:
        t = ctx.trace
        result = run_maybe_async(runner.run(task=message))
        final = None
        names: Dict[str, str] = {}
        for m in attr(result, "messages") or []:
            kind = attr(m, "type") or type(m).__name__
            usage = attr(m, "models_usage")
            if usage:
                t.llm("autogen", input_tokens=int(attr(usage, "prompt_tokens", 0) or 0), output_tokens=int(attr(usage, "completion_tokens", 0) or 0))
            if kind == "ToolCallRequestEvent":
                for call in attr(m, "content") or []:
                    names[str(attr(call, "id"))] = attr(call, "name")
                    t.event("tool_called", {"tool": attr(call, "name"), "callId": attr(call, "id"), "arguments": _args(attr(call, "arguments"))})
            elif kind == "ToolCallExecutionEvent":
                for res in attr(m, "content") or []:
                    cid = str(attr(res, "call_id"))
                    bad = bool(attr(res, "is_error"))
                    t.event("tool_failed" if bad else "tool_completed",
                            {"tool": attr(res, "name") or names.get(cid, ""), "callId": cid, ("error" if bad else "result"): attr(res, "content")})
            elif kind == "HandoffMessage":
                t.handoff(str(attr(m, "source")), str(attr(m, "target")))
            elif kind in ("TextMessage", "ToolCallSummaryMessage") and attr(m, "source") != "user":
                final = attr(m, "content")
        return final
    agent.__agencheck_info__ = {"name": "autogen-agent", "framework": "autogen", "capabilities": {"level": 3, "toolCalls": True, "handoffs": True, "tokenUsage": True}, **(info or {})}  # type: ignore[attr-defined]
    return agent
