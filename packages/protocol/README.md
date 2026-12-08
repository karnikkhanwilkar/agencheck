# Agencheck Universal Agent Protocol — v1.0

Language-neutral JSON Schemas (draft 2020-12). Any agent, in any language, that speaks this
contract can be evaluated by Agencheck.

| Schema | Purpose |
|---|---|
| `agent-request.schema.json` | What Agencheck sends to an agent (`kind: "execute"` or `"describe"`) |
| `agent-result.schema.json`  | What an agent returns: `status`, `output`, `error`, `trace`, `usage` |
| `trace.schema.json`         | Execution trace: canonical `events`, simplified `toolCalls`, or OpenTelemetry `otelSpans` |
| `agent-info.schema.json`    | Identity + capability declaration returned for `describe` |
| `eval-case.schema.json`     | One dataset case (JSON array or JSONL line) |
| `run-report.schema.json`    | The machine-readable report each run produces |

## Transports

* **HTTP** — `POST <url>` with an AgentRequest body, respond with an AgentResult.
* **Subprocess** — Agencheck spawns the command, writes one AgentRequest JSON line to stdin,
  closes stdin, and reads one AgentResult JSON document from stdout. Logs go to stderr.
* **Native SDK** — implement `AgentAdapter.execute()` (TypeScript) or a callable (Python).

## Versioning

`protocolVersion` is `MAJOR.MINOR`. Minor versions only add optional fields. Agencheck accepts
any `1.x` agent and rejects a different major version during `validate`.

## Honesty rule

If a metric needs information the agent did not provide (for example, tool metrics without a
trace), the metric returns `not_evaluable` — never an assumed pass or a zero.
