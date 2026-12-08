"""Framework adapters: wrap an agent built with a popular framework as an Agencheck protocol agent.

Every adapter returns ``fn(message, ctx)`` — usable with ``agencheck.main(fn)``, ``agencheck.serve_http(fn)``
or ``agencheck.evaluate(fn, dataset)``. Adapters only *read* framework results (duck typing), so installing
Agencheck never installs any framework (PRD §12).

Support classification (PRD §13) is listed in COMPATIBILITY and in docs/integrations.md.
"""
from .messages import record_messages, wrap_messages_agent
from .langgraph import wrap_langgraph
from .crewai import wrap_crewai
from .autogen import wrap_autogen
from .openai_agents import wrap_openai_agents
from .claude_agent_sdk import wrap_claude_agent_sdk

COMPATIBILITY = {
    "langgraph": "officially verified (contract tests + real langgraph integration test when installed)",
    "crewai": "protocol-compatible (contract tests against CrewOutput/step-callback shapes)",
    "autogen": "protocol-compatible (contract tests against AgentChat TaskResult shapes)",
    "openai-agents": "protocol-compatible (contract tests against RunResult.new_items shapes)",
    "claude-agent-sdk": "protocol-compatible (contract tests against query() message shapes)",
    "openai/anthropic message transcripts": "protocol-compatible (any framework that can export chat messages)",
}

__all__ = ["record_messages", "wrap_messages_agent", "wrap_langgraph", "wrap_crewai", "wrap_autogen",
           "wrap_openai_agents", "wrap_claude_agent_sdk", "COMPATIBILITY"]
