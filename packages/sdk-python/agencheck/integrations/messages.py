"""Generic adapter for anything that returns a chat transcript (OpenAI or Anthropic format)."""
from __future__ import annotations

import asyncio
import inspect
import json
from typing import Any, Callable, Dict, List, Optional

from ..runtime import AgentContext


def attr(obj: Any, name: str, default: Any = None) -> Any:
    """Reads a field from an object or a dict (frameworks mix pydantic models, dataclasses and dicts)."""
    if isinstance(obj, dict):
        return obj.get(name, default)
    return getattr(obj, name, default)


def run_maybe_async(value: Any) -> Any:
    """Awaits coroutines and drains async iterators from synchronous agent code."""
    if inspect.isawaitable(value):
        return _run(value)
    if hasattr(value, "__aiter__"):
        async def drain() -> List[Any]:
            return [x async for x in value]
        return _run(drain())
    return value


def _run(coro: Any) -> Any:
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(coro)
    import concurrent.futures as cf  # already inside a loop: run on a helper thread
    with cf.ThreadPoolExecutor(1) as ex:
        return ex.submit(asyncio.run, coro).result()


def _jsonish(v: Any) -> Any:
    if isinstance(v, str):
        try:
            return json.loads(v)
        except ValueError:
            return v
    if hasattr(v, "model_dump"):
        return v.model_dump()
    return v


def record_messages(ctx: AgentContext, messages: List[Any]) -> None:
    """Records tool calls, tool results and usage from an OpenAI- or Anthropic-format transcript into ctx.trace."""
    t = ctx.trace
    names: Dict[str, str] = {}
    for m in messages:
        role = attr(m, "role")
        usage = attr(m, "usage")
        if role == "assistant" and usage:
            t.llm(str(attr(m, "model", "unknown")),
                  input_tokens=int(attr(usage, "input_tokens", attr(usage, "prompt_tokens", 0)) or 0),
                  output_tokens=int(attr(usage, "output_tokens", attr(usage, "completion_tokens", 0)) or 0))
        for tc in attr(m, "tool_calls") or []:
            fn = attr(tc, "function") or {}
            name = attr(fn, "name") or attr(tc, "name") or ""
            cid = str(attr(tc, "id") or "")
            names[cid] = name
            t.event("tool_called", {"tool": name, "callId": cid, "arguments": _jsonish(attr(fn, "arguments", attr(tc, "arguments", attr(tc, "args"))))})
        if role == "tool" and attr(m, "tool_call_id"):
            cid = str(attr(m, "tool_call_id"))
            t.event("tool_completed", {"tool": names.get(cid, attr(m, "name", "")), "callId": cid, "result": _jsonish(attr(m, "content"))})
        content = attr(m, "content")
        if isinstance(content, list):
            for b in content:
                btype = attr(b, "type")
                if btype == "tool_use":
                    names[str(attr(b, "id"))] = str(attr(b, "name"))
                    t.event("tool_called", {"tool": attr(b, "name"), "callId": attr(b, "id"), "arguments": attr(b, "input")})
                elif btype == "tool_result":
                    cid = str(attr(b, "tool_use_id"))
                    bad = bool(attr(b, "is_error"))
                    t.event("tool_failed" if bad else "tool_completed", {"tool": names.get(cid, ""), "callId": cid, ("error" if bad else "result"): attr(b, "content")})


def final_text(messages: List[Any]) -> Any:
    for m in reversed(messages):
        if attr(m, "role") == "assistant":
            c = attr(m, "content")
            if isinstance(c, list):
                texts = [attr(b, "text") for b in c if attr(b, "type") == "text"]
                if texts:
                    return "".join(texts)
            elif c:
                return c
    return None


def wrap_messages_agent(run: Callable[[Any, AgentContext], List[Any]], output: Optional[Callable[[List[Any]], Any]] = None) -> Callable[[Any, AgentContext], Any]:
    """``run(message, ctx)`` returns a transcript; the adapter records it and returns the final assistant text."""
    def agent(message: Any, ctx: AgentContext) -> Any:
        msgs = run_maybe_async(run(message, ctx))
        record_messages(ctx, msgs)
        return (output or final_text)(msgs)
    agent.__name__ = getattr(run, "__name__", "messages_agent")
    return agent
