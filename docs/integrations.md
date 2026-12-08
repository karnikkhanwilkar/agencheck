# Framework integrations

Agencheck never requires a framework: adapters only *read* framework results. Install the
framework you already use; Agencheck adds nothing to your dependency tree.

| Framework | Adapter | What is captured | Classification |
|---|---|---|---|
| LangGraph | `agencheck.integrations.wrap_langgraph(graph)` | node trajectory, `AIMessage.tool_calls`, `ToolMessage` (incl. `status="error"`), `usage_metadata`, `thread_id` = session | **Officially verified**: real `StateGraph` + `ToolNode` test (`tests/test_langgraph_real.py`) |
| CrewAI | `wrap_crewai(crew)` | tool calls via `step_callback`, task-to-agent handoffs, `CrewOutput.token_usage` | Protocol-compatible (contract tests) |
| AutoGen AgentChat ≥ 0.4 | `wrap_autogen(agent_or_team)` | `ToolCallRequestEvent` / `ToolCallExecutionEvent` (`is_error`), `HandoffMessage`, `models_usage` | Protocol-compatible (contract tests) |
| OpenAI Agents SDK | `wrap_openai_agents(agent, runner=Runner)` | `tool_call_item`, `tool_call_output_item`, `handoff_output_item`, response usage | Protocol-compatible (contract tests) |
| Claude Agent SDK (Python) | `wrap_claude_agent_sdk(query, options=...)` | `ToolUseBlock`, `ToolResultBlock` (`is_error`), `ResultMessage` usage + `total_cost_usd` | Protocol-compatible (contract tests) |
| Anything with a chat transcript | `wrap_messages_agent(fn)` (Python) or `trace.messages` (any language) | OpenAI `tool_calls` + `role: "tool"`, Anthropic `tool_use` / `tool_result` | Protocol-compatible |

Classifications follow PRD §13: *protocol-compatible* = connects through the protocol and passes
contract tests against the framework's documented result shapes; *officially verified* = also
passes an integration test against the real framework package. Promote an adapter by adding a
real-package test like `tests/test_langgraph_real.py` (CI installs the package and runs it).

## Example: LangGraph

```python
# my_agent.py
import agencheck
from agencheck.integrations import wrap_langgraph
from my_app.graph import graph          # your compiled StateGraph

agent = wrap_langgraph(graph)
if __name__ == "__main__":
    agencheck.main(agent)
```

```json
{ "agents": { "support-lg": { "type": "python", "path": "my_agent.py:agent", "trusted": true } } }
```

Then `agencheck run --agent support-lg --dataset refunds` (Node) or
`agencheck-py run --agent support-lg --dataset refunds` (Python).
