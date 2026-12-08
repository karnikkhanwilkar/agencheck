"""CrewAI adapter.

    from agencheck.integrations import wrap_crewai
    agent = wrap_crewai(crew)            # inputs={"query": message, **context}

Tool calls are captured through CrewAI's ``step_callback`` (AgentAction-like objects with ``tool`` /
``tool_input`` / ``result``); task delegation between agents is recorded as handoffs; token usage comes
from ``CrewOutput.token_usage``.
"""
from __future__ import annotations

from typing import Any, Callable, Dict, Optional

from ..runtime import AgentContext
from .messages import attr, run_maybe_async


def wrap_crewai(crew: Any, *, input_key: str = "query", make_inputs: Optional[Callable[[Any, AgentContext], Dict[str, Any]]] = None,
                info: Optional[Dict[str, Any]] = None) -> Callable[[Any, AgentContext], Any]:
    def agent(message: Any, ctx: AgentContext) -> Any:
        t = ctx.trace
        previous = getattr(crew, "step_callback", None)

        def on_step(step: Any) -> None:
            steps = step if isinstance(step, list) else [step]
            for s in steps:
                tool = attr(s, "tool")
                if tool:
                    cid = t.event("tool_called", {"tool": tool, "callId": None, "arguments": attr(s, "tool_input")})
                    t.events[-1]["data"]["callId"] = cid
                    result = attr(s, "result")
                    if result is not None:
                        failed = isinstance(result, str) and result.lower().startswith(("error", "i encountered an error"))
                        t.event("tool_failed" if failed else "tool_completed", {"tool": tool, "callId": cid, ("error" if failed else "result"): result})
            if callable(previous):
                previous(step)

        try:
            crew.step_callback = on_step
        except (AttributeError, ValueError):
            pass  # immutable crew: tool calls won't be captured (level 1)
        inputs = make_inputs(message, ctx) if make_inputs else {input_key: message, **ctx.context}
        try:
            out = run_maybe_async(crew.kickoff(inputs=inputs))
        finally:
            try:
                crew.step_callback = previous
            except (AttributeError, ValueError):
                pass
        last_role = None
        for task in attr(out, "tasks_output") or []:
            role = attr(task, "agent")
            if last_role and role and role != last_role:
                t.handoff(str(last_role), str(role))
            last_role = role or last_role
        usage = attr(out, "token_usage")
        if usage:
            t.llm("crewai", input_tokens=int(attr(usage, "prompt_tokens", 0) or 0), output_tokens=int(attr(usage, "completion_tokens", 0) or 0))
        return attr(out, "raw", out)
    agent.__agencheck_info__ = {"name": "crewai-crew", "framework": "crewai", "capabilities": {"level": 3, "toolCalls": True, "handoffs": True, "tokenUsage": True}, **(info or {})}  # type: ignore[attr-defined]
    return agent
