# Contributing to Agencheck

Thanks for helping! Issues and pull requests are welcome.

## Setup
```bash
npm install
pip install -e packages/sdk-python
npm test               # TypeScript build + tests
npm run test:python    # Python tests
```

## Good first contributions
- **A framework adapter** (`packages/sdk-python/agencheck/integrations/`): read the framework's run result,
  emit `tool_called` / `tool_completed` / `tool_failed` / `agent_handoff` events, add a contract test and,
  ideally, a real-package test like `tests/test_langgraph_real.py` (that makes it *officially verified*).
- **A metric** (`packages/agencheck/src/core/metrics/`, mirrored in `packages/sdk-python/agencheck/engine/metrics.py`).
  Scores are in [0, 1]; return `not_evaluable` (never 0 or a pass) when information is missing.
  The cross-language parity test keeps both engines identical.
- **An example agent** in another language using the HTTP protocol.

## Rules
- The protocol (`packages/protocol/schemas`) is versioned: minor versions only add optional fields.
- Keep the core dependency-free; framework/provider SDKs stay optional.
- Every behaviour change needs a test. Run both test suites before opening a PR.
- Update `CHANGELOG.md` under an "Unreleased" heading.
