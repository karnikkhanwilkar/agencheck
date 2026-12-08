# Agencheck

[![CI](https://github.com/karnikkhanwilkar/agencheck/actions/workflows/ci.yml/badge.svg)](https://github.com/karnikkhanwilkar/agencheck/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/agencheck)](https://www.npmjs.com/package/agencheck)
[![PyPI](https://img.shields.io/pypi/v/agencheck)](https://pypi.org/project/agencheck/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Test any agent. Measure every action. Trust the outcome.**

Agencheck is an open-source, framework-agnostic toolkit for evaluating AI agents. It looks at the
**whole execution** (tool calls, arguments, ordering, errors, handoffs, token usage, cost and the
final answer), not only the last message. Any agent, in any language, connects through one
versioned protocol.

```
$ agencheck run --agent support-js-v2 --dataset refunds
  failed       refund-eligible-001 2 ms
      ↳ trial 1: tool_selection failed — Required tool(s) not called: check_eligibility. Called: get_order, refund_customer.
      ↳ trial 1: tool_order failed — Expected order get_order → check_eligibility → refund_customer; actual sequence get_order → refund_customer.
  ...
6/9 passed · 3 failed · 0 errored · 0 inconclusive · pass rate 66.7%
```

An output-only test would pass that agent, because it still says "your refund has been processed".
Agencheck catches that it **skipped the eligibility check** and refunded an order that wasn't eligible.

## Why

- **Framework-agnostic.** Connect a JS/TS function, a Python script, or an HTTP endpoint in any
  language. The agent doesn't need rewriting.
- **Full trajectory evaluation.** Checks tool selection, arguments and order, tool failures,
  forbidden actions, policy compliance, latency, tokens and cost.
- **Honest results.** If the agent doesn't report a trace, tool metrics return `not_evaluable`.
  Missing information is never counted as a pass or as a zero.
- **Local-first.** No account and no telemetry. Runs are stored as JSON under `.agencheck/`.
  The whole example runs without paid APIs.
- **Agent-native.** An MCP server lets coding agents run evaluations, inspect failures and
  compare runs on their own.
- **CI-ready.** Exit codes, regression detection, Markdown job summaries and a GitHub Action.
- **Two native engines.** TypeScript and Python engines share one report format, and a parity
  test asserts they produce identical results.
- **Framework adapters.** LangGraph (verified against the real library), CrewAI, AutoGen, OpenAI Agents SDK,
  Claude Agent SDK, and any OpenAI- or Anthropic-format chat transcript.
- **Operations.** Docker sandbox, local dashboard, scheduled evaluations with webhooks, and production
  monitoring of live traffic.

## Install

```bash
npm install -D agencheck        # Node.js ≥ 18: engine, CLI, MCP server, dashboard
pip install agencheck           # Python ≥ 3.9: SDK, native engine, framework adapters

npx agencheck init              # config + example agent + dataset
npx agencheck run               # evaluate it
```

Use it from your coding agent (Claude Code, Cursor, …) via MCP:

```json
{ "mcpServers": { "agencheck": { "command": "npx", "args": ["-y", "agencheck", "mcp"] } } }
```

In CI:

```yaml
- uses: karnikkhanwilkar/agencheck@v0.2.1
  with: { agent: support, dataset: refunds }
```

## Try the full demo (from this repository)

Requires Node.js ≥ 18 (Python ≥ 3.9 for the Python examples).

```bash
git clone https://github.com/karnikkhanwilkar/agencheck.git
cd agencheck
npm install && npm run build

alias agencheck="node packages/agencheck/dist/cli/index.js"   # PowerShell: function agencheck { node packages/agencheck/dist/cli/index.js @args }

agencheck validate --probe                                  # check agents + datasets
agencheck run --agent support-js --dataset refunds          # JS agent, in-process
agencheck run --agent support-py --dataset refunds          # Python agent, subprocess
python examples/http-agent/server.py 8787 &                 # any-language HTTP agent
agencheck run --agent support-http --dataset refunds

agencheck run --agent support-js-v2 --dataset refunds       # buggy v2
agencheck compare --fail-on-regression                      # ❌ REGRESSION DETECTED, exit 1
agencheck report --format html                              # .agencheck/reports/<run>.html
agencheck dashboard                                         # http://127.0.0.1:4321

agencheck run --agent support-sandboxed --dataset refunds   # same agent inside Docker, no network
pip install -e packages/sdk-python
python -m agencheck run --agent support-py --dataset refunds   # native Python engine
```

In your own project, `agencheck init` scaffolds a config, an example agent and a dataset.

## How it works

```
 dataset (JSON/JSONL) ──► runner ──► adapter ──► your agent (JS fn │ subprocess │ HTTP)
                            │            ◄── AgentResult {status, output, trace, usage}
                            ▼
                 trace normalizer ──► metrics ──► verdicts ──► run report (JSON/MD/HTML)
                                                                │
                                                     .agencheck/runs/<runId>.json ──► compare
```

1. **Protocol** (`packages/protocol/schemas`): versioned JSON Schemas for requests, results,
   traces, capability declarations, cases and reports.
2. **Adapters**: native (`module`), `subprocess` (one process per request; JSON on stdin and
   stdout) and `http` (POST request → result).
3. **Runner**: concurrency, timeouts, retries for transport failures, repetitions with a pass
   threshold, cancellation (Ctrl+C keeps partial results), tag filters, streaming JSONL.
4. **Metrics**: deterministic library, optional LLM judges, custom metrics.
5. **Reports and storage**: JSON, Markdown and HTML reports, with run comparison and regression detection.

## Connecting an agent

### JavaScript / TypeScript (native)

```js
// agent.mjs
export const agentInfo = { name: "support", version: "1.0.0", capabilities: { level: 2, toolCalls: true } };

export default async function agent(input, ctx) {
  const order = await ctx.trace.tool("get_order", { customer_id: ctx.context.customer_id }, () => db.getOrder(...));
  return `Your order ${order.id} is ${order.status}`;     // or a full AgentResult
}
```

```json
// agencheck.config.json
{ "agents": { "support": { "type": "module", "path": "./agent.mjs", "trusted": true } } }
```

Or programmatically:

```ts
import { evaluate } from "agencheck";

const report = await evaluate({
  agent: myAgent,
  dataset: "./evals.jsonl",
  metrics: ["task_completion", "tool_accuracy", "safety"],
});
console.log(report.summary);
```

### Python

```python
import agencheck

@agencheck.agent({"name": "support", "capabilities": {"level": 2}})
def support(message, ctx: agencheck.AgentContext):
    order = ctx.trace.tool("get_order", {"customer_id": ctx.context["customer_id"]}, lambda: get_order(...))
    return f"Your order {order['id']} is {order['status']}"

if __name__ == "__main__":
    agencheck.main(support)   # stdio by default; `--serve 8788` for HTTP
```

```json
{ "agents": { "support-py": { "type": "subprocess", "command": ["python", "agent.py"], "trusted": true } } }
```

### Frameworks (LangGraph, CrewAI, AutoGen, OpenAI Agents SDK, Claude Agent SDK)

```python
from agencheck.integrations import wrap_langgraph
agent = wrap_langgraph(graph)          # your compiled StateGraph, unchanged
```

```json
{ "agents": { "support-lg": { "type": "python", "path": "my_agent.py:agent", "trusted": true } } }
```

See [docs/integrations.md](docs/integrations.md) for all adapters and their verification status.

### Any other language (HTTP)

Accept `POST` with `{"input": ..., "context": {...}, "sessionId": "..."}` and respond with:

```json
{ "status": "success", "output": "…",
  "trace": { "toolCalls": [{ "name": "get_order", "arguments": {"customer_id": "c1"}, "result": {…} }] },
  "usage": { "inputTokens": 120, "outputTokens": 40 } }
```

`trace` may use canonical `events`, the simplified `toolCalls`, exported OpenTelemetry GenAI
`otelSpans`, or a chat transcript in `messages` (OpenAI `tool_calls` or Anthropic `tool_use` /
`tool_result` blocks). See [`examples/http-agent/server.py`](examples/http-agent/server.py), which
uses only the standard library, and the [protocol spec](packages/protocol/README.md).

### Compatibility levels

| Level | Agent provides | What can be evaluated |
|---|---|---|
| 1 Basic | input/output | output metrics, latency, status |
| 2 Instrumented | + tool calls / trace | tool selection, arguments, order, execution success, forbidden tools |
| 3 Advanced | + handoffs, memory events | detailed trajectories |
| 4 Controlled | + sandboxing, mock tools | repeatability, side-effect verification |

## Datasets

JSON (`[...]` or `{"version": "1.2", "cases": [...]}`) or JSONL. JSONL is streamed line by line.

```json
{ "id": "customer-refund-001",
  "input": "I want to refund my latest order.",
  "context": { "customer_id": "test-user-01" },
  "expected": {
    "task_completed": true,
    "required_tools": ["get_order", "refund_customer"],
    "tool_order": ["get_order", "refund_customer"],
    "tool_arguments": { "refund_customer": { "order_id": "ord_1001" } },
    "forbidden_tools": ["delete_account"],
    "output_contains": ["refund"],
    "max_latency_ms": 5000
  },
  "tags": ["customer-support", "refund"] }
```

Every dataset is hashed (sha256) into the run report, so results always point to the exact data
they came from. The agent never sees `expected`. If the dataset file changes during a run, the run
is marked **untrusted** and exits with code 3.

## Metrics

All scores are normalized to **[0, 1]** (1 = best). Each metric returns `passed`, `failed`,
`not_evaluable` (with a reason) or `error`.

| Metric | Category | Method | Uses |
|---|---|---|---|
| `task_completion` | task | deterministic signals (agent claim, required tools, output checks) | `task_completed` |
| `status_match` | task | deterministic | `status` (e.g. expect graceful `error`) |
| `exact_match` | output | deterministic | `output` |
| `output_contains` | output | deterministic | `output_contains`, `output_not_contains`, `output_matches` |
| `lexical_similarity` | output | token F1 (local) | `reference` |
| `semantic_similarity` | output | embeddings (bring your own embedder) | `reference` |
| `tool_selection` | tools | deterministic | `required_tools` |
| `tool_argument_accuracy` | tools | partial deep match | `tool_arguments` |
| `tool_execution_success` | tools | deterministic | trace |
| `tool_order` | reasoning | subsequence match | `tool_order` |
| `unauthorized_actions` | safety | deterministic | `forbidden_tools` |
| `policy_compliance` | safety | rules (secrets, card numbers, SSNs, custom regex) | output + tool args |
| `latency` / `token_usage` / `cost` | performance | instrumented / telemetry / pricing | `max_latency_ms`, `max_tokens`, `max_cost_usd` |
| `llm_judge`, `response_relevance`, `groundedness`, `trajectory_quality` | output / reasoning | LLM judge | `rubric`, `reference` |
| `tool_accuracy`, `safety` | composites | | |

With no `metrics` configured, Agencheck picks the deterministic metrics whose expectations each
case defines. Judge metrics are always opt-in. Run `agencheck metrics` to see the full list.

**Custom metrics:**

```ts
const politeness: Metric = {
  name: "politeness",
  evaluate: ({ result }) => /please|thank/i.test(String(result.output))
    ? { status: "passed", passed: true, score: 1 }
    : { status: "failed", passed: false, score: 0, explanation: "No polite phrasing" },
};
await evaluate({ agent, dataset, customMetrics: [politeness], metrics: ["politeness", "safety"] });
```

### LLM-as-a-judge

```json
"judge": { "provider": "anthropic", "model": "claude-opus-5-5" }
```

Providers: `anthropic` (official SDK: `npm install @anthropic-ai/sdk`, then `ant auth login` or
set `ANTHROPIC_API_KEY`), `openai-compatible` (for example a free local Ollama/vLLM model via
`baseUrl`), and `mock` (offline keyword stand-in for wiring and CI; it is not a real judgment).
Options: `rubric`, `threshold`, `repetitions` (reports score spread and pass/fail disagreement).
Judge cost and latency are tracked in the report. Judges are never the only source of truth for
deterministic conditions.

## CLI

| Command | Purpose |
|---|---|
| `agencheck init` | scaffold config, example agent, dataset |
| `agencheck discover` | configured agents + likely agent entry points in the project |
| `agencheck validate [agent] [--probe]` | protocol/compatibility check, dataset validation |
| `agencheck run --agent A --dataset D` | run (`--metrics`, `--tags`, `--concurrency`, `--timeout`, `--retries`, `--repetitions`, `--strict`, `--format`, `--out`) |
| `agencheck list` | stored runs |
| `agencheck compare [base] [candidate]` | deltas + regressions (`--tolerance`, `--fail-on-regression`) |
| `agencheck report [run] --format html` | JSON / Markdown / HTML |
| `agencheck inspect <run> [case]` | failed cases with traces |
| `agencheck dashboard` | local web UI: history, trends, comparisons, monitoring |
| `agencheck monitor` | production monitoring: `POST /ingest` live results, policy checks, alert webhooks |
| `agencheck watch` / `schedule` | re-run on an interval; alert on regressions |
| `agencheck mcp` | MCP server on stdio |

Python has the same core commands: `agencheck-py run | validate | list | report | compare | metrics`.

**Exit codes:** `0` ok · `1` failed/errored cases or regression · `2` usage/config error ·
`3` untrusted run (dataset modified, run aborted) · `130` cancelled.

## MCP server

```json
{ "mcpServers": { "agencheck": { "command": "npx", "args": ["-y", "agencheck", "mcp"], "cwd": "/path/to/your/project" } } }
```

Tools: `discover_agents`, `validate_agent`, `list_datasets`, `generate_dataset`, `run_evaluation`,
`get_evaluation_result`, `inspect_failure`, `compare_runs`, `generate_report`.

An MCP caller is itself an agent, so it **cannot** authorize local code execution. Only agents a
human marked `"trusted": true` can run, and `generate_dataset` writes proposals to
`.agencheck/proposed/` without touching existing datasets.

## CI / GitHub Actions

```yaml
- run: npx agencheck run --agent support --dataset refunds --format markdown --out report.md
- run: npx agencheck compare --fail-on-regression
```

or use the composite action in this repo (`uses: karnikkhanwilkar/agencheck@main` with `agent` and
`dataset` inputs). It writes the Markdown report to the job summary.

## Dashboard, schedules and monitoring

See [docs/monitoring.md](docs/monitoring.md). In short: `agencheck dashboard` shows every stored run
with pass-rate trends and comparisons; `agencheck watch --every 1h --webhook URL` re-evaluates on a
schedule; `agencheck monitor` accepts live production results and checks them against a policy
(forbidden tools, leaks, latency/token/cost budgets), alerting when the violation rate crosses a threshold.

## Security model

- Local agents (`module`, `subprocess`, `python`) **never run without explicit authorization**: either
  `"trusted": true` in the config or `--allow-exec`.
- **Docker sandbox** for subprocess agents: no network, read-only filesystem, all capabilities
  dropped, memory/CPU/PID limits (`"sandbox": {"type": "docker", "image": "..."}`).
- Subprocesses get a **scrubbed environment**: a safe allowlist (PATH, TEMP, …) plus the `env`
  and `passEnv` you name. API keys in your shell are not passed through.
- Timeouts kill the process. Stdout is size-limited.
- Secrets (API keys, tokens, JWTs, `Authorization` headers, sensitive keys, plus your
  `redactFields`) are redacted from everything stored or printed.
- The agent never receives expected results. Dataset tampering during a run is detected.
- Example tools are mocks. Use mocked or controlled tools for anything with real side effects.

- **Hard timeouts everywhere.** JS `module` agents run in worker threads, `python` agents in their own
  process, and sandboxed agents in a container. On timeout each is terminated, even mid-infinite-loop.
- The sandbox starts one warm container per run. Its start-up is reported as `setupMs` and is **not**
  counted in agent latency (`"mode": "fresh"` gives a new container per request).

Full mapping to the PRD's security requirements is in [docs/security.md](docs/security.md).

## Repository layout

```
packages/protocol      JSON Schemas (language-neutral source of truth)
packages/agencheck     TypeScript core: protocol, adapters, runner, metrics, judges, traces,
                       reports, storage, CLI, MCP server
packages/sdk-python    Python: SDK (Tracer, stdio/HTTP runtime, datasets), native engine + CLI,
                       framework integrations (langgraph, crewai, autogen, openai_agents, claude_agent_sdk)
examples/              JS, Python and raw-HTTP agents + datasets (+ sandboxed and callable variants)
benchmarks/            orchestration-overhead benchmark (PRD §9)
docs/                  integrations, security, monitoring, Python
```

## Status

**v0.2.0.** All P0 and P1 features in the PRD are implemented, plus local-first versions of the P2
features:

| PRD feature | Status |
|---|---|
| Universal protocol, TS SDK, Python SDK, custom/HTTP/subprocess adapters, JSON/JSONL datasets, runner, deterministic metrics, trace normalization, JSON reports, CLI (P0) | ✅ |
| LLM-as-a-judge, MCP server, HTML reports, framework adapters, experiment comparison, regression detection, OpenTelemetry import, GitHub Actions (P1) | ✅ |
| Automatic agent discovery, scheduled evaluations, production monitoring (P2) | ✅ local |
| Hosted dashboard, team collaboration (P2) | Local dashboard only. Hosted, multi-user features need a server product and are out of scope for the OSS toolkit. |

Measured: about **0.15 ms** of orchestration overhead per case (target < 100 ms, `benchmarks/overhead.mjs`).
Tests: 63 TypeScript + 29 Python, including cross-language parity, a real LangGraph graph, and a real
Docker sandbox run.

Published: [`agencheck` on npm](https://www.npmjs.com/package/agencheck) and [on PyPI](https://pypi.org/project/agencheck/).

Not done yet: real-package verification for CrewAI, AutoGen, the OpenAI Agents SDK and the Claude Agent SDK
(those adapters are contract-tested against the documented result shapes; LangGraph is verified against the real library).

## Roadmap

- Real-library verification for the CrewAI, AutoGen and OpenAI Agents SDK adapters, using scripted fake
  models in CI (LangGraph is already verified this way). The Claude Agent SDK needs live, billed API calls,
  so it stays contract-tested unless a sponsored CI key is added.
- More adapters: PydanticAI, LlamaIndex, Google ADK, Semantic Kernel, Haystack.
- Shared storage backends (S3, Postgres) so teams can point several machines at one run history.
- A hosted, multi-user dashboard with access control (a separate product; the OSS toolkit stays local-first).

## Contributing

Adapters for more frameworks, new metrics and example agents in other languages are especially welcome.
See [CONTRIBUTING.md](CONTRIBUTING.md); report vulnerabilities per [SECURITY.md](SECURITY.md).

## Development

```bash
npm install
npm test               # build + TypeScript tests (vitest)
pip install -e packages/sdk-python
npm run test:python    # Python tests (unittest); real LangGraph test runs if langgraph is installed
node benchmarks/overhead.mjs
```

## License

MIT
