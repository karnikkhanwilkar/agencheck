"""LangGraph adapter. Works with any compiled graph whose state has a ``messages`` list of LangChain messages.

    from agencheck.integrations import wrap_langgraph
    agent = wrap_langgraph(graph)              # graph = builder.compile(checkpointer=...)
    agencheck.main(agent)

Reads AIMessage.tool_calls, ToolMessage (tool_call_id, status), AIMessage.usage_metadata, and the graph's
node sequence (as custom events). Uses ``sessionId`` as the LangGraph ``thread_id``.
"""
from __future__ import annotations

from typing import Any, Callable, Dict, Optional

from ..runtime import AgentContext
from .messages import attr, run_maybe_async


def _kind(m: Any) -> str:
    t = attr(m, "type") or ""
    if t in ("ai", "human", "tool", "system"):
        return t
    if isinstance(m, tuple) and m:
        return {"user": "human", "assistant": "ai"}.get(m[0], m[0])
    return type(m).__name__.replace("MessageChunk", "").replace("Message", "").lower()


def wrap_langgraph(graph: Any, *, input_key: str = "messages", make_input: Optional[Callable[[Any, AgentContext], Dict[str, Any]]] = None,
                   config: Optional[Dict[str, Any]] = None, info: Optional[Dict[str, Any]] = None) -> Callable[[Any, AgentContext], Any]:
    def agent(message: Any, ctx: AgentContext) -> Any:
        state = make_input(message, ctx) if make_input else {input_key: [("user", message)] if isinstance(message, str) else message}
        cfg = dict(config or {})
        if ctx.session_id:
            cfg.setdefault("configurable", {}).setdefault("thread_id", ctx.session_id)
        t = ctx.trace
        final: Any = None
        if hasattr(graph, "stream"):
            # stream_mode="updates" yields {node_name: state_update} per step — gives us the node trajectory.
            for chunk in graph.stream(state, cfg, stream_mode="updates"):
                for node, update in (chunk or {}).items():
                    t.event("custom", {"node": node}, name=f"node:{node}")
                    for m in (attr(update, input_key) or []) if isinstance(update, dict) else []:
                        _record(ctx, m)
                        if _kind(m) == "ai" and attr(m, "content"):
                            final = attr(m, "content")
        else:
            out = run_maybe_async(graph.invoke(state, cfg))
            for m in attr(out, input_key) or []:
                _record(ctx, m)
                if _kind(m) == "ai" and attr(m, "content"):
                    final = attr(m, "content")
        if isinstance(final, list):
            final = "".join(attr(b, "text", "") if not isinstance(b, str) else b for b in final)
        return final
    agent.__agencheck_info__ = {"name": "langgraph-agent", "framework": "langgraph", "capabilities": {"level": 2, "toolCalls": True, "tokenUsage": True}, **(info or {})}  # type: ignore[attr-defined]
    return agent


def _record(ctx: AgentContext, m: Any) -> None:
    t = ctx.trace
    k = _kind(m)
    if k == "ai":
        usage = attr(m, "usage_metadata")
        if usage:
            t.llm(str((attr(m, "response_metadata") or {}).get("model_name", "unknown")),
                  input_tokens=int(attr(usage, "input_tokens", 0) or 0), output_tokens=int(attr(usage, "output_tokens", 0) or 0))
        for tc in attr(m, "tool_calls") or []:
            t.event("tool_called", {"tool": attr(tc, "name"), "callId": attr(tc, "id"), "arguments": attr(tc, "args")})
    elif k == "tool":
        failed = attr(m, "status") == "error"
        t.event("tool_failed" if failed else "tool_completed",
                {"tool": attr(m, "name"), "callId": attr(m, "tool_call_id"), ("error" if failed else "result"): attr(m, "content")})
