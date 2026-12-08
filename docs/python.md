# Python: SDK, native engine and CLI

`pip install -e packages/sdk-python` (zero dependencies).

- **Expose an agent:** `agencheck.main(fn)` (stdio, or `--serve PORT` for HTTP), `python -m agencheck.serve file.py:fn`.
- **Trace it:** `ctx.trace.tool(name, args, fn)`, `with ctx.trace.call(...)`, `ctx.trace.llm(model, ...)`, `.handoff()`, `.memory()`.
- **Evaluate natively:**

```python
from agencheck import evaluate
report = evaluate(my_agent, "evals/refunds.jsonl", metrics=["task_completion", "tool_selection"], concurrency=4)
print(report["summary"])
```

- **CLI:** `agencheck-py run | validate | list | report | compare | metrics` (also `python -m agencheck ...`),
  reading the same `agencheck.config.json`. Agent types: `python` (callable), `subprocess` (+ Docker sandbox),
  `http`, and `module` (JS, executed through Node).

The Python engine writes the same `RunReport` schema into the same `.agencheck/runs/` directory, so
`agencheck compare`, `report --format html` and the dashboard work on Python runs.
`tests/test_engine.py::CrossLanguageParityTest` asserts both engines produce identical verdicts,
metric statuses and scores on the example dataset. Not ported to Python (use the Node CLI): HTML reports,
the MCP server, dashboard/monitoring, and the Anthropic/OpenAI-compatible judges (Python has the mock judge
and accepts any callable `judge(rubric, input, output, reference) -> {"score", "explanation"}`).
