# Dashboard, scheduled evaluations and production monitoring

## Dashboard
`agencheck dashboard` → http://127.0.0.1:4321 — run history grouped by agent × dataset with pass-rate
sparklines, full HTML reports per run, side-by-side comparisons, and the monitoring view. Read-only,
local, no external assets. JSON APIs: `/api/runs`, `/api/monitor`.

## Scheduled evaluations
- `agencheck watch --agent support --dataset refunds --every 1h [--webhook URL] [--max-runs N]`
- `agencheck schedule` runs every entry of `"schedules": [{"agent", "dataset", "every", "webhook"?, "metrics"?, "tolerance"?}]`.

Each run is compared with the previous run of the **same agent on the same dataset**. A regression,
failed or errored cases trigger the webhook (`{"event": "regression" | "failures", runId, summary, comparison}`).
For CI, prefer a cron-triggered workflow (`on: schedule`) running `agencheck run` + `agencheck compare --fail-on-regression`.

## Production monitoring
`agencheck monitor [--port 4500] [--token SECRET]` starts the dashboard plus `POST /ingest`:

```bash
curl -X POST http://127.0.0.1:4500/ingest -H "authorization: Bearer SECRET" -H "content-type: application/json" \
  -d '{"agentId": "support", "input": "refund pls", "latencyMs": 420,
       "result": {"status": "success", "output": "Done", "trace": {"toolCalls": [{"name": "refund_customer", "arguments": {}}]}}}'
```

Live traffic has no expected answers, so it is checked against a **policy** in the config:

```json
"monitor": { "forbidden_tools": ["delete_account"], "max_latency_ms": 3000, "max_tokens": 4000, "max_cost_usd": 0.05,
             "forbiddenPatterns": ["internal use only"], "alertThreshold": 0.2, "window": 50, "webhook": "https://..." }
```

Checks: secrets/PII leaks + custom patterns, forbidden tools, tool failures, agent errors, latency/token/cost budgets.
Records are sanitized and appended to `.agencheck/monitor/YYYY-MM-DD.jsonl`. When the violation rate over the last
`window` events exceeds `alertThreshold`, the webhook fires once (until the rate recovers).
