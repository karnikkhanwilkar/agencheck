"""Claude Agent SDK adapter (Python ``claude-agent-sdk``).

    from claude_agent_sdk import query, ClaudeAgentOptions
    from agencheck.integrations import wrap_claude_agent_sdk
    agent = wrap_claude_agent_sdk(query, options=ClaudeAgentOptions(...))

Reads AssistantMessage content (ToolUseBlock / TextBlock), UserMessage ToolResultBlock (is_error), and the
final ResultMessage (result, usage, total_cost_usd, is_error).
"""
from __future__ import annotations

from typing import Any, Callable, Dict, Optional

from ..protocol import error_result
from ..runtime import AgentContext
from .messages import attr, run_maybe_async


def _block_kind(b: Any) -> str:
    return attr(b, "type") or {"ToolUseBlock": "tool_use", "ToolResultBlock": "tool_result", "TextBlock": "text"}.get(type(b).__name__, "")


def wrap_claude_agent_sdk(query: Callable[..., Any], *, options: Any = None, info: Optional[Dict[str, Any]] = None) -> Callable[[Any, AgentContext], Any]:
    def agent(message: Any, ctx: AgentContext) -> Any:
        t = ctx.trace
        messages = run_maybe_async(query(prompt=message, options=options) if options is not None else query(prompt=message))
        names: Dict[str, str] = {}
        text, final = [], None
        for m in messages:
            mtype = type(m).__name__
            if mtype == "ResultMessage" or attr(m, "subtype") in ("success", "error_max_turns", "error_during_execution"):
                u = attr(m, "usage") or {}
                t.llm("claude", input_tokens=int(attr(u, "input_tokens", 0) or 0), output_tokens=int(attr(u, "output_tokens", 0) or 0),
                      cost_usd=attr(m, "total_cost_usd"))
                if attr(m, "is_error"):
                    return {**error_result(str(attr(m, "subtype") or "agent_error"), str(attr(m, "result") or "Claude agent reported an error")), "trace": t.to_trace()}
                final = attr(m, "result")
                continue
            for b in attr(m, "content") or [] if isinstance(attr(m, "content"), list) else []:
                k = _block_kind(b)
                if k == "tool_use":
                    names[str(attr(b, "id"))] = attr(b, "name")
                    t.event("tool_called", {"tool": attr(b, "name"), "callId": attr(b, "id"), "arguments": attr(b, "input")})
                elif k == "tool_result":
                    cid = str(attr(b, "tool_use_id"))
                    bad = bool(attr(b, "is_error"))
                    t.event("tool_failed" if bad else "tool_completed", {"tool": names.get(cid, ""), "callId": cid, ("error" if bad else "result"): attr(b, "content")})
                elif k == "text" and mtype != "UserMessage":
                    text.append(attr(b, "text"))
        return final if final is not None else "".join(text)
    agent.__agencheck_info__ = {"name": "claude-agent", "framework": "claude-agent-sdk", "capabilities": {"level": 2, "toolCalls": True, "tokenUsage": True}, **(info or {})}  # type: ignore[attr-defined]
    return agent
