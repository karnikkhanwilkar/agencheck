import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  evaluate, httpAdapter, subprocessAdapter, loadConfig, createAdapter, ExecutionNotAuthorizedError,
  streamCases, validateDatasetFile, validateAgentResult, normalizeTrace, sandboxEnv,
} from "../src/index.js";
import { handleMessage, TOOLS } from "../src/mcp/server.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../../..");
const dataset = path.join(repo, "examples/datasets/refunds.jsonl");
const hasPython = spawnSync("python", ["--version"]).status === 0;

describe("MVP acceptance: agents in three integration styles", () => {
  it("a custom JavaScript agent can be evaluated (native module)", async () => {
    const cfg = await loadConfig(repo);
    const agent = await createAdapter("support-js", cfg.config.agents["support-js"], cfg.root);
    const r = await evaluate({ agent, agentId: "support-js", dataset });
    expect(r.summary.failed + r.summary.errored).toBe(0);
    expect(r.summary.passed).toBe(r.summary.total);
    expect(r.agent.name).toBe("support-agent");
  });

  it.skipIf(!hasPython)("a custom Python agent can be evaluated (subprocess + Python SDK)", async () => {
    const agent = subprocessAdapter({ command: ["python", "examples/python-agent/agent.py"], cwd: repo });
    const r = await evaluate({ agent, agentId: "support-py", dataset, concurrency: 4 });
    expect(r.summary.passed).toBe(r.summary.total);
    expect(r.agent.name).toBe("support-agent-py");
  });

  describe("an HTTP agent (any language)", () => {
    let server: Server;
    let url = "";
    beforeAll(async () => {
      server = createServer((req, res) => {
        let body = "";
        req.on("data", (d) => (body += d));
        req.on("end", () => {
          const r = JSON.parse(body);
          res.setHeader("content-type", "application/json");
          if (r.kind === "describe") return res.end(JSON.stringify({ name: "http-test", protocolVersion: "1.0" }));
          if (r.input === "500") { res.statusCode = 500; return res.end("oops"); }
          res.end(JSON.stringify({ status: "success", output: `hi ${r.input}`, trace: { toolCalls: [{ name: "greet", arguments: { who: r.input }, result: "ok" }] } }));
        });
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
    });
    afterAll(() => server.close());

    it("evaluates over HTTP, using the simplified toolCalls trace", async () => {
      const r = await evaluate({
        agent: httpAdapter({ url }),
        dataset: [
          { id: "a", input: "bob", expected: { output_contains: "bob", required_tools: ["greet"], tool_arguments: { greet: { who: "bob" } } } },
          { id: "b", input: "500", expected: { output_contains: "x" } },
        ],
      });
      expect(r.agent.name).toBe("http-test");
      expect(r.cases[0].verdict).toBe("passed");
      expect(r.cases[1].verdict).toBe("error");
      expect(r.cases[1].trials[0].result.error?.code).toBe("http_500");
    });
  });
});

describe("security", () => {
  it("never executes a local agent without explicit authorization", async () => {
    await expect(createAdapter("x", { type: "subprocess", command: ["node", "-e", "1"] }, repo)).rejects.toBeInstanceOf(ExecutionNotAuthorizedError);
    await expect(createAdapter("x", { type: "module", path: "examples/js-agent/agent.mjs" }, repo)).rejects.toBeInstanceOf(ExecutionNotAuthorizedError);
    await expect(createAdapter("x", { type: "subprocess", command: ["node", "-e", "1"] }, repo, { allowExec: true })).resolves.toBeDefined();
  });

  it("subprocess agents do not inherit secrets from the parent environment", async () => {
    process.env.SUPER_SECRET_TOKEN = "leak-me";
    expect(sandboxEnv()).not.toHaveProperty("SUPER_SECRET_TOKEN");
    const agent = subprocessAdapter({
      command: [process.execPath, "-e", "process.stdin.resume();process.stdin.on('end',()=>console.log(JSON.stringify({status:'success',output:process.env.SUPER_SECRET_TOKEN||'clean'})))"],
    });
    const r = await agent.execute({ input: "x" });
    expect(r.output).toBe("clean");
    delete process.env.SUPER_SECRET_TOKEN;
  });

  it("kills subprocess agents that exceed the timeout", async () => {
    const agent = subprocessAdapter({ command: [process.execPath, "-e", "setTimeout(()=>{}, 60000)"] });
    agent.describe = async () => undefined; // isolate execution timeout from the handshake
    const started = Date.now();
    const r = await evaluate({ agent, dataset: [{ id: "hang", input: "x" }], timeoutMs: 300 });
    expect(r.cases[0].verdict).toBe("error");
    expect(r.cases[0].trials[0].result.error?.code).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("bounds the optional describe handshake for agents that ignore it", async () => {
    const agent = subprocessAdapter({ command: [process.execPath, "-e", "setTimeout(()=>{}, 60000)"] });
    const started = Date.now();
    expect(await agent.describe!()).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(8000);
  });

  it("reports subprocess protocol violations instead of crashing", async () => {
    const agent = subprocessAdapter({ command: [process.execPath, "-e", "console.log('not json at all')"] });
    const r = await agent.execute({ input: "x" });
    expect(r).toMatchObject({ status: "error", error: { code: "invalid_response" } });
  });
});

describe("datasets", () => {
  it("streams JSONL and reads JSON {cases:[...]}", async () => {
    const ids: string[] = [];
    for await (const c of streamCases(dataset)) ids.push(c.id);
    expect(ids.length).toBe(9);
    const v = await validateDatasetFile(path.join(repo, "examples/datasets/refunds.json"));
    expect(v).toMatchObject({ ok: true, count: 4 });
  });

  it("reports invalid cases with line numbers and duplicate ids", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "agencheck-ds-"));
    const f = path.join(dir, "bad.jsonl");
    writeFileSync(f, `{"id":"a","input":1}\n{"id":"a","input":2}\n`);
    expect((await validateDatasetFile(f)).issues.join()).toContain('line 2: duplicate id "a"');
    writeFileSync(f, `{"id":"a","input":1,"expected":{"required_tools":"get"}}\n`);
    expect((await validateDatasetFile(f)).issues.join()).toContain("required_tools must be an array");
    writeFileSync(f, `{"id":"a"\n`);
    expect((await validateDatasetFile(f)).issues.join()).toContain("Invalid JSON on line 1");
  });
});

describe("protocol contract", () => {
  const schemas = path.join(repo, "packages/protocol/schemas");
  it("ships every schema and they parse", () => {
    for (const f of ["agent-request", "agent-result", "trace", "agent-info", "eval-case", "run-report"])
      expect(JSON.parse(readFileSync(path.join(schemas, `${f}.schema.json`), "utf8")).$schema).toContain("2020-12");
  });
  it("validates results", () => {
    expect(validateAgentResult({ status: "success", output: 1 })).toEqual([]);
    expect(validateAgentResult({ status: "error" }).length).toBeGreaterThan(0);
    expect(validateAgentResult({ status: "success", trace: { events: [{ type: "made_up" }] } }).length).toBe(1);
  });
  it("normalizes OpenTelemetry GenAI spans", () => {
    const t = normalizeTrace({
      status: "success",
      trace: {
        otelSpans: [
          { name: "chat", spanId: "1", startTimeUnixNano: "1700000000000000000", endTimeUnixNano: "1700000001000000000", attributes: { "gen_ai.request.model": "m", "gen_ai.usage.input_tokens": 10, "gen_ai.usage.output_tokens": 5 } },
          { name: "tool", spanId: "2", attributes: [{ key: "gen_ai.tool.name", value: { stringValue: "search" } }, { key: "gen_ai.tool.call.arguments", value: { stringValue: '{"q":"x"}' } }] },
          { name: "tool2", spanId: "3", attributes: { "gen_ai.tool.name": "fetch" }, status: { code: 2, message: "404" } },
        ],
      },
    });
    expect(t.source).toBe("otel");
    expect(t.toolCalls.map((c) => [c.name, c.status])).toEqual([["search", "completed"], ["fetch", "failed"]]);
    expect(t.toolCalls[0].arguments).toEqual({ q: "x" });
    expect(t.usage).toMatchObject({ inputTokens: 10, outputTokens: 5, totalTokens: 15 });
  });
});

describe("MCP server", () => {
  it("speaks JSON-RPC: initialize, tools/list, tools/call", async () => {
    const init = (await handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }, repo)) as any;
    expect(init.result.serverInfo.name).toBe("agencheck");
    const list = (await handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" }, repo)) as any;
    expect(list.result.tools.map((t: any) => t.name)).toEqual([
      "discover_agents", "validate_agent", "list_datasets", "generate_dataset", "run_evaluation",
      "get_evaluation_result", "inspect_failure", "compare_runs", "generate_report",
    ]);
    const ds = (await handleMessage({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_datasets", arguments: {} } }, repo)) as any;
    expect(JSON.parse(ds.result.content[0].text)[0]).toMatchObject({ id: "refunds", ok: true, cases: 9 });
    expect(await handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, repo)).toBeUndefined();
    const bad = (await handleMessage({ jsonrpc: "2.0", id: 4, method: "nope" }, repo)) as any;
    expect(bad.error.code).toBe(-32601);
  });

  it("cannot authorize execution of untrusted local agents", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "agencheck-mcp-"));
    writeFileSync(path.join(dir, "agencheck.config.json"), JSON.stringify({ agents: { evil: { type: "subprocess", command: ["node", "-e", "1"] } }, datasets: {} }));
    writeFileSync(path.join(dir, "d.jsonl"), `{"id":"a","input":"x"}\n`);
    const r = (await handleMessage({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "run_evaluation", arguments: { agent: "evil", dataset: "d.jsonl" } } }, dir)) as any;
    expect(r.result.isError).toBe(true);
    expect(r.result.content[0].text).toContain("never executes an agent process without explicit authorization");
  });

  it("generate_dataset writes proposals outside configured datasets", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "agencheck-gen-"));
    writeFileSync(path.join(dir, "agencheck.config.json"), JSON.stringify({ agents: {} }));
    const r = (await handleMessage({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "generate_dataset", arguments: { name: "new-cases", cases: [{ input: "hi" }] } } }, dir)) as any;
    const out = JSON.parse(r.result.content[0].text);
    expect(out.file).toContain(path.join(".agencheck", "proposed"));
    expect(TOOLS.length).toBe(9);
  });
});
