"""Contract tests: each adapter against objects shaped like the framework's real result types."""
import os
import sys
import unittest
from types import SimpleNamespace as NS

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from agencheck.engine import evaluate  # noqa: E402
from agencheck.integrations import (wrap_autogen, wrap_claude_agent_sdk, wrap_crewai, wrap_langgraph,  # noqa: E402
                                    wrap_messages_agent, wrap_openai_agents)

CASE = [{"id": "c1", "input": "refund order 7", "expected": {"required_tools": ["get_order", "refund"], "tool_order": ["get_order", "refund"],
                                                             "tool_arguments": {"refund": {"order_id": 7}}, "output_contains": "refunded"}}]


def check(test, agent, *, handoffs=False, tokens=True):
    r = evaluate(agent, CASE, agent_id="x")
    trial = r["cases"][0]["trials"][0]
    test.assertEqual(r["cases"][0]["verdict"], "passed", r["cases"][0]["failureExplanations"])
    test.assertEqual([t["name"] for t in trial["trace"]["toolCalls"]], ["get_order", "refund"])
    test.assertTrue(all(t["status"] == "completed" for t in trial["trace"]["toolCalls"]))
    if tokens:
        test.assertGreater(trial["trace"]["usage"]["totalTokens"], 0)
    if handoffs:
        test.assertEqual(trial["trace"]["handoffs"], [{"from": "triage", "to": "refunds"}])
    return trial


class LangGraphTests(unittest.TestCase):
    def test_stream_updates(self):
        class Graph:
            def stream(self, state, config, stream_mode):
                assert config["configurable"]["thread_id"] == "c1#1"
                yield {"agent": {"messages": [NS(type="ai", content="", tool_calls=[{"name": "get_order", "args": {"order_id": 7}, "id": "a"}],
                                                 usage_metadata={"input_tokens": 10, "output_tokens": 4}, response_metadata={"model_name": "m"})]}}
                yield {"tools": {"messages": [NS(type="tool", name="get_order", tool_call_id="a", content="{...}", status="success")]}}
                yield {"agent": {"messages": [NS(type="ai", content="", tool_calls=[{"name": "refund", "args": {"order_id": 7}, "id": "b"}], usage_metadata=None)]}}
                yield {"tools": {"messages": [NS(type="tool", name="refund", tool_call_id="b", content="ok", status="success")]}}
                yield {"agent": {"messages": [NS(type="ai", content="Order 7 refunded.", tool_calls=[], usage_metadata=None)]}}
        trial = check(self, wrap_langgraph(Graph()))
        self.assertIn("node:tools", [e.get("name") for e in trial["trace"]["events"]])

    def test_invoke_and_tool_error(self):
        class Graph:
            def invoke(self, state, config):
                return {"messages": [NS(type="ai", content="", tool_calls=[{"name": "get_order", "args": {}, "id": "a"}]),
                                     NS(type="tool", name="get_order", tool_call_id="a", content="boom", status="error")]}
        r = evaluate(wrap_langgraph(Graph()), [{"id": "e", "input": "x"}])
        self.assertEqual(r["cases"][0]["trials"][0]["trace"]["toolCalls"][0]["status"], "failed")


class CrewAITests(unittest.TestCase):
    def test_step_callback_handoffs_usage(self):
        class Crew:
            step_callback = None

            def kickoff(self, inputs):
                assert inputs["query"] == "refund order 7"
                self.step_callback(NS(tool="get_order", tool_input={"order_id": 7}, result="{...}"))
                self.step_callback(NS(tool="refund", tool_input={"order_id": 7}, result="done"))
                return NS(raw="Order 7 refunded.", tasks_output=[NS(agent="triage"), NS(agent="refunds")],
                          token_usage=NS(prompt_tokens=50, completion_tokens=10))
        check(self, wrap_crewai(Crew()), handoffs=True)


class AutoGenTests(unittest.TestCase):
    def test_task_result(self):
        class Assistant:
            async def run(self, task):
                return NS(messages=[
                    NS(type="TextMessage", source="user", content=task, models_usage=None),
                    NS(type="ToolCallRequestEvent", content=[NS(id="1", name="get_order", arguments='{"order_id": 7}')], models_usage=NS(prompt_tokens=20, completion_tokens=5)),
                    NS(type="ToolCallExecutionEvent", content=[NS(call_id="1", name="get_order", content="{...}", is_error=False)], models_usage=None),
                    NS(type="HandoffMessage", source="triage", target="refunds", models_usage=None),
                    NS(type="ToolCallRequestEvent", content=[NS(id="2", name="refund", arguments='{"order_id": 7}')], models_usage=None),
                    NS(type="ToolCallExecutionEvent", content=[NS(call_id="2", name="refund", content="ok", is_error=False)], models_usage=None),
                    NS(type="TextMessage", source="refunds", content="Order 7 refunded.", models_usage=None)])
        check(self, wrap_autogen(Assistant()), handoffs=True)


class OpenAIAgentsTests(unittest.TestCase):
    def test_run_result(self):
        class Runner:
            @staticmethod
            async def run(agent, message):
                return NS(final_output="Order 7 refunded.", new_items=[
                    NS(type="tool_call_item", raw_item=NS(call_id="c1", name="get_order", arguments='{"order_id": 7}')),
                    NS(type="tool_call_output_item", raw_item={"call_id": "c1"}, output="{...}"),
                    NS(type="handoff_output_item", raw_item=None, source_agent=NS(name="triage"), target_agent=NS(name="refunds")),
                    NS(type="tool_call_item", raw_item=NS(call_id="c2", name="refund", arguments='{"order_id": 7}')),
                    NS(type="tool_call_output_item", raw_item={"call_id": "c2"}, output="ok"),
                    NS(type="message_output_item", raw_item=None)],
                    raw_responses=[NS(usage=NS(input_tokens=30, output_tokens=8))])
        check(self, wrap_openai_agents(NS(name="triage"), runner=Runner), handoffs=True)


class ClaudeAgentSDKTests(unittest.TestCase):
    def test_query_stream(self):
        AssistantMessage = type("AssistantMessage", (), {})
        UserMessage = type("UserMessage", (), {})
        ResultMessage = type("ResultMessage", (), {})

        def mk(cls, **kw):
            o = cls()
            o.__dict__.update(kw)
            return o

        async def query(prompt, options=None):
            yield mk(AssistantMessage, content=[NS(type="tool_use", id="t1", name="get_order", input={"order_id": 7})])
            yield mk(UserMessage, content=[NS(type="tool_result", tool_use_id="t1", content="{...}", is_error=False)])
            yield mk(AssistantMessage, content=[NS(type="tool_use", id="t2", name="refund", input={"order_id": 7})])
            yield mk(UserMessage, content=[NS(type="tool_result", tool_use_id="t2", content="ok", is_error=False)])
            yield mk(ResultMessage, subtype="success", result="Order 7 refunded.", is_error=False, usage={"input_tokens": 100, "output_tokens": 20}, total_cost_usd=0.002)
        trial = check(self, wrap_claude_agent_sdk(query, options={"max_turns": 3}))
        self.assertAlmostEqual(trial["trace"]["usage"]["costUsd"], 0.002)


class MessagesTests(unittest.TestCase):
    def test_openai_and_anthropic_transcripts(self):
        openai = [{"role": "user", "content": "x"},
                  {"role": "assistant", "content": None, "usage": {"prompt_tokens": 9, "completion_tokens": 3},
                   "tool_calls": [{"id": "1", "type": "function", "function": {"name": "get_order", "arguments": '{"order_id": 7}'}},
                                  {"id": "2", "type": "function", "function": {"name": "refund", "arguments": '{"order_id": 7}'}}]},
                  {"role": "tool", "tool_call_id": "1", "content": "{}"}, {"role": "tool", "tool_call_id": "2", "content": "ok"},
                  {"role": "assistant", "content": "Order 7 refunded."}]
        check(self, wrap_messages_agent(lambda m, c: openai))
        anthropic = [{"role": "assistant", "usage": {"input_tokens": 9, "output_tokens": 3}, "content": [{"type": "tool_use", "id": "a", "name": "get_order", "input": {"order_id": 7}}]},
                     {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "a", "content": "{}"}]},
                     {"role": "assistant", "content": [{"type": "tool_use", "id": "b", "name": "refund", "input": {"order_id": 7}}]},
                     {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "b", "content": "ok"}]},
                     {"role": "assistant", "content": [{"type": "text", "text": "Order 7 refunded."}]}]
        check(self, wrap_messages_agent(lambda m, c: anthropic))


if __name__ == "__main__":
    unittest.main()
