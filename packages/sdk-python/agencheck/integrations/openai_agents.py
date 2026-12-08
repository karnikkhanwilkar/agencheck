"""OpenAI Agents SDK adapter.

    from agents import Agent, Runner
    from agencheck.integrations import wrap_openai_agents
    agent = wrap_openai_agents(my_agent, runner=Runner)

Reads RunResult.new_items (tool_call_item, tool_call_output_item, handoff_output_item) and
RunResult.raw_responses[*].usage. Uses ``Runner.run`` (async) or ``Runner.run_sync``.
"""
from __future__ import annotations

import json
from typing import Any, Callable, Dict, Optional

from ..runtime import AgentContext
from .messages import attr, run_maybe_async


def wrap_openai_agents(agent_obj: Any, *, runner: Any = None, info: Optional[Dict[str, Any]] = None) -> Callable[[Any, AgentContext], Any]:
    if runner is None:
        from agents import Runner as runner  # type: ignore[no-redef]  # optional dependency

    def agent(message: Any, ctx: AgentContext) -> Any:
        t = ctx.trace
        result = run_maybe_async(runner.run(agent_obj, message)) if hasattr(runner, "run") else runner.run_sync(agent_obj, message)
        names: Dict[str, str] = {}
        for item in attr(result, "new_items") or []:
            kind = attr(item, "type")
            raw = attr(item, "raw_item")
            if kind == "tool_call_item":
                cid = str(attr(raw, "call_id") or attr(raw, "id"))
                name = attr(raw, "name")
                names[cid] = name
                args = attr(raw, "arguments")
                try:
                    args = json.loads(args) if isinstance(args, str) else args
                except ValueError:
                    pass
                t.event("tool_called", {"tool": name, "callId": cid, "arguments": args})
            elif kind == "tool_call_output_item":
                cid = str(attr(raw, "call_id"))
                t.event("tool_completed", {"tool": names.get(cid, ""), "callId": cid, "result": attr(item, "output")})
            elif kind == "handoff_output_item":
                t.handoff(str(attr(attr(item, "source_agent"), "name")), str(attr(attr(item, "target_agent"), "name")))
        for resp in attr(result, "raw_responses") or []:
            u = attr(resp, "usage")
            if u:
                t.llm("openai-agents", input_tokens=int(attr(u, "input_tokens", 0) or 0), output_tokens=int(attr(u, "output_tokens", 0) or 0))
        return attr(result, "final_output")
    agent.__agencheck_info__ = {"name": attr(agent_obj, "name", "openai-agent"), "framework": "openai-agents", "capabilities": {"level": 3, "toolCalls": True, "handoffs": True, "tokenUsage": True}, **(info or {})}  # type: ignore[attr-defined]
    return agent
