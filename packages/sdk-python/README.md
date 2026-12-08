# agencheck (Python SDK)

Expose any Python agent to the [Agencheck](https://github.com/karnikkhanwilkar/agencheck)
universal agent evaluation protocol. Zero dependencies.

```python
import agencheck

@agencheck.agent({"name": "support", "capabilities": {"level": 2, "toolCalls": True}})
def support(message, ctx: agencheck.AgentContext):
    order = ctx.trace.tool("get_order", {"id": 1}, lambda: {"id": 1, "status": "shipped"})
    ctx.trace.llm("my-model", input_tokens=120, output_tokens=30)
    return f"Order {order['id']} is {order['status']}"

if __name__ == "__main__":
    agencheck.main(support)   # stdio transport; `python agent.py --serve 8788` for HTTP
```

- `Tracer`: `tool()`, `call()` context manager, `llm()`, `handoff()`, `memory()`
- `run_stdio` / `serve_http` / `handle_request`: transports
- `agencheck.dataset`: `case()`, `validate()`, `write()` / `load()` for JSON and JSONL
- `agencheck-py run ...`: forwards to the Node.js evaluation engine

Tests: `python -m unittest discover -s tests`

## Native engine and CLI (v0.2)

```python
from agencheck import evaluate
report = evaluate(support, "evals/refunds.jsonl", concurrency=4)
```

`agencheck-py run --agent support --dataset refunds` (or `python -m agencheck ...`) reads `agencheck.config.json`
and writes the same run files as the Node CLI. Framework adapters live in `agencheck.integrations`
(LangGraph, CrewAI, AutoGen, OpenAI Agents SDK, Claude Agent SDK, chat transcripts). See `docs/python.md`.
