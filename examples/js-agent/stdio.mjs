// Subprocess (stdio) entry point for the JS example agent — used by the Docker-sandboxed config.
// Reads one AgentRequest from stdin, writes one AgentResult to stdout. No dependencies.
import agent, { agentInfo } from "./agent.mjs";
import { randomUUID } from "node:crypto";

let raw = "";
process.stdin.on("data", (d) => (raw += d)).on("end", async () => {
  const req = JSON.parse(raw || "{}");
  if (req.kind === "describe") return console.log(JSON.stringify(agentInfo));
  const events = [];
  const ev = (type, data) => events.push({ id: randomUUID(), type, timestamp: new Date().toISOString(), data });
  const trace = {
    async tool(name, args, fn) {
      const callId = randomUUID();
      ev("tool_called", { tool: name, callId, arguments: args });
      try { const r = await fn(); ev("tool_completed", { tool: name, callId, result: r }); return r; }
      catch (e) { ev("tool_failed", { tool: name, callId, error: String(e.message ?? e) }); throw e; }
    },
    llm: (model, usage) => ev("llm_response", { model, usage }),
  };
  try {
    let out = await agent(req.input, { context: req.context, sessionId: req.sessionId, metadata: req.metadata, trace });
    if (!(out && (out.status === "success" || out.status === "error"))) out = { status: "success", output: out };
    out.trace ??= { events };
    console.log(JSON.stringify(out));
  } catch (e) {
    console.log(JSON.stringify({ status: "error", error: { code: e.code ?? "agent_exception", message: String(e.message ?? e) }, trace: { events } }));
  }
});
