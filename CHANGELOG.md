# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [0.2.1] - 2026-12-08

### Added
- Hard timeouts for every agent type: JS `module` agents run in terminable worker threads (default
  `isolation: "worker"`), `python` agents run in their own process, `evaluate(fn, isolate=True)` in Python.
- Warm Docker sandbox (default): one container per run via `docker exec`; start-up reported as `setupMs`
  and excluded from latency. `"mode": "fresh"` keeps a container per request.
- `setup()` hook on `AgentAdapter`.

## [0.2.0] - 2026-12-08

### Added
- Native Python engine and CLI (`agencheck-py`, `python -m agencheck`), schema-compatible with the TypeScript engine.
- Framework adapters: LangGraph (verified against the real library), CrewAI, AutoGen, OpenAI Agents SDK, Claude Agent SDK, chat transcripts.
- `trace.messages`: OpenAI `tool_calls` and Anthropic `tool_use`/`tool_result` transcripts.
- Docker sandbox for subprocess agents; `python` agent type (`file.py:function`).
- `agencheck dashboard`, `agencheck monitor` (production ingest + policy checks + alerts), `agencheck watch` / `schedule`.
- Overhead benchmark (≈0.15 ms per case).

### Fixed
- Optional `describe` handshake now times out after 5 s.
- Python engine: exact timeouts and cancellation of queued cases; UTF-8 console output on Windows.

## [0.1.0] - 2026-12-08

### Added
- Universal Agent Protocol v1.0 (JSON Schemas), TypeScript SDK, Python SDK.
- Module, subprocess and HTTP adapters; runner with concurrency, timeouts, retries, repetitions, cancellation.
- 15 deterministic metrics, composites, LLM judges; JSON/Markdown/HTML reports; run comparison.
- CLI, MCP server (9 tools), GitHub Action, examples.
