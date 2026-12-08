"""Real LangGraph integration test (PRD §13 "officially verified"). Skipped unless `langgraph` is installed.

Builds a genuine LangGraph StateGraph with a deterministic fake chat model (no API keys) and the prebuilt
ToolNode, then evaluates it through the adapter.
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

try:
    from langchain_core.messages import AIMessage
    from langchain_core.tools import tool
    from langgraph.graph import END, START, MessagesState, StateGraph
    from langgraph.prebuilt import ToolNode
    HAVE = True
except ImportError:
    HAVE = False


@unittest.skipUnless(HAVE, "langgraph not installed")
class RealLangGraphTest(unittest.TestCase):
    def test_tool_calling_graph(self):
        from agencheck.engine import evaluate
        from agencheck.integrations import wrap_langgraph

        @tool
        def get_order(order_id: int) -> str:
            """Look up an order."""
            return f"order {order_id}: delivered"

        @tool
        def refund(order_id: int) -> str:
            """Refund an order."""
            return "refunded"

        script = iter([
            AIMessage(content="", tool_calls=[{"name": "get_order", "args": {"order_id": 7}, "id": "c1"}], usage_metadata={"input_tokens": 12, "output_tokens": 5, "total_tokens": 17}),
            AIMessage(content="", tool_calls=[{"name": "refund", "args": {"order_id": 7}, "id": "c2"}]),
            AIMessage(content="Order 7 refunded."),
        ])

        def model(state: MessagesState):
            return {"messages": [next(script)]}

        def route(state: MessagesState):
            return "tools" if state["messages"][-1].tool_calls else END

        g = StateGraph(MessagesState)
        g.add_node("agent", model)
        g.add_node("tools", ToolNode([get_order, refund]))
        g.add_edge(START, "agent")
        g.add_conditional_edges("agent", route, ["tools", END])
        g.add_edge("tools", "agent")
        r = evaluate(wrap_langgraph(g.compile()), [{"id": "lg", "input": "refund order 7", "expected": {
            "required_tools": ["get_order", "refund"], "tool_order": ["get_order", "refund"], "tool_arguments": {"refund": {"order_id": 7}},
            "output_contains": "refunded", "max_tokens": 100}}])
        self.assertEqual(r["cases"][0]["verdict"], "passed", r["cases"][0]["failureExplanations"])


if __name__ == "__main__":
    unittest.main()
