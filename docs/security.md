# Security model

| PRD §10 requirement | How Agencheck meets it |
|---|---|
| Never execute an agent process without explicit authorization | `module`, `subprocess` and `python` agents need `"trusted": true` (set by a human in the config) or `--allow-exec`. The MCP server can never pass `--allow-exec`. |
| Sandboxed execution | `"sandbox": {"type": "docker", "image": "..."}` on subprocess agents: `--network none`, read-only root FS + read-only mount, `--cap-drop ALL`, `no-new-privileges`, memory / CPU / PID limits, `--init`. |
| Configurable network restrictions | `sandbox.network` (default `false`). Without Docker, network is not restricted — use the sandbox for untrusted agents. |
| Prevent secrets in logs / sanitize traces / redact fields | Every stored or printed payload is sanitized: sensitive keys (`api_key`, `authorization`, `token`, …), token patterns (Anthropic/OpenAI keys, GitHub tokens, AWS keys, Slack tokens, JWTs, Bearer headers) and your `redactFields`. Metrics still see the raw output, so leaks are *detected* (`policy_compliance`) but never *stored*. |
| Restrict filesystem access for subprocesses | Without Docker: the process runs in its configured `cwd` with a scrubbed environment (only PATH/TEMP/… plus `env` and `passEnv`). With Docker: only the mount is visible, read-only. |
| Timeouts and resource limits | Per-case timeout kills the process (or container); stdout capped at 10 MB; the optional `describe` handshake is capped at 5 s; Docker adds memory/CPU/PID limits. |
| Mock tools and isolated environments | Examples use mock tools; agents can declare `capabilities.mockTools`. |
| Agent cannot modify its expected results or config | The agent receives only `input`, `context`, `sessionId`, `metadata` — never `expected`. Dataset files are hashed before and after every run; a change marks the run **untrusted** (exit code 3). MCP `generate_dataset` writes to `.agencheck/proposed/`, never into configured datasets. |
| Production execution requires explicit configuration | Production monitoring is passive (ingest of results you send); `agencheck monitor` binds to 127.0.0.1 and supports a bearer token (`--token` / `AGENCHECK_INGEST_TOKEN`). |

**Known limitation:** an *in-process* agent (`module` in Node, a callable in Python) runs inside the
evaluator. Timeouts stop waiting for it but cannot kill it. Use `subprocess` + Docker for untrusted code.
Docker Desktop container start-up (2–10 s on Windows/macOS) counts toward measured latency.
