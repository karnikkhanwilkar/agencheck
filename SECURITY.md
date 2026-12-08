# Security policy

Agencheck executes agents, so we treat isolation bugs seriously.

**Report a vulnerability privately** via GitHub → *Security* → *Report a vulnerability* on this repository
(please don't open a public issue). Expect an acknowledgement within 3 days.

In scope: running an untrusted agent without authorization, sandbox escapes caused by Agencheck's Docker flags,
secrets leaking into reports/logs, an agent reading or altering expected results, MCP permission bypasses.

See [docs/security.md](docs/security.md) for the security model and known limitations.
