import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  normalizeTrace, evaluate, dockerCommand, createAdapter, loadConfig, evaluateLive, monitorStats, shouldAlert,
  parseInterval, runSchedules, sparkline, createDashboardServer, MonitorStore, type Schedule,
} from "../src/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../../..");
const sdkPython = path.join(repo, "packages/sdk-python");
const hasPython = spawnSync("python", ["--version"]).status === 0;
const hasDockerImage = spawnSync("docker", ["image", "inspect", "node:22-trixie-slim"]).status === 0;

describe("message-transcript traces", () => {
  it("normalizes OpenAI chat tool_calls", () => {
    const t = normalizeTrace({
      status: "success",
      trace: {
        messages: [
          { role: "user", content: "refund" },
          { role: "assistant", usage: { prompt_tokens: 10, completion_tokens: 4 }, tool_calls: [{ id: "1", type: "function", function: { name: "get_order", arguments: '{"id":7}' } }] },
          { role: "tool", tool_call_id: "1", content: '{"status":"ok"}' },
          { role: "assistant", tool_calls: [{ id: "2", function: { name: "refund", arguments: "{}" } }] },
          { role: "tool", tool_call_id: "2", content: "Error: card declined" },
        ],
      },
    });
    expect(t.source).toBe("messages");
    expect(t.toolCalls.map((c) => [c.name, c.status])).toEqual([["get_order", "completed"], ["refund", "failed"]]);
    expect(t.toolCalls[0].arguments).toEqual({ id: 7 });
    expect(t.usage?.totalTokens).toBe(14);
  });

  it("normalizes Anthropic tool_use / tool_result blocks", () => {
    const t = normalizeTrace({
      status: "success",
      trace: {
        messages: [
          { role: "assistant", content: [{ type: "text", text: "checking" }, { type: "tool_use", id: "a", name: "search", input: { q: "x" } }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: [{ type: "text", text: "found" }] }] },
        ],
      },
    });
    expect(t.toolCalls).toMatchObject([{ name: "search", status: "completed", arguments: { q: "x" }, result: "found" }]);
  });
});

describe("docker sandbox", () => {
  it("builds a locked-down docker command", () => {
    const cmd = dockerCommand(["node", "agent.mjs"], { type: "docker", image: "node:22" }, "/proj", "./agent");
    expect(cmd.slice(0, 3)).toEqual(["docker", "run", "--rm"]);
    for (const flag of ["--network", "none", "--cap-drop", "ALL", "--read-only", "no-new-privileges"]) expect(cmd).toContain(flag);
    expect(cmd.slice(-3)).toEqual(["node:22", "node", "agent.mjs"]);
    expect(dockerCommand(["x"], { type: "docker", image: "i", network: true, readOnly: false }, "/p")).not.toContain("--read-only");
  });

  it.skipIf(!hasDockerImage)("runs the example agent inside a container with no network", async () => {
    const cfg = await loadConfig(repo);
    const agent = await createAdapter("support-sandboxed", cfg.config.agents["support-sandboxed"], cfg.root);
    const r = await evaluate({ agent, dataset: [{ id: "s", input: "Where is my order?", context: { customer_id: "test-user-03" }, expected: { required_tools: ["get_order"], output_contains: "shipped" } }], timeoutMs: 60000 });
    await agent.close?.();
    expect(r.cases[0].verdict).toBe("passed");
  }, 90000);
});

describe("python agent type", () => {
  it.skipIf(!hasPython)("serves a plain Python callable through `python -m agencheck.serve`", async () => {
    const prev = process.env.PYTHONPATH;
    process.env.PYTHONPATH = sdkPython;
    try {
      const agent = await createAdapter("pyfn", { type: "python", path: "examples/python-agent/agent.py:support_agent", trusted: true }, repo);
      const r = await evaluate({ agent, dataset: path.join(repo, "examples/datasets/refunds.jsonl"), concurrency: 4 });
      expect(r.summary.passed).toBe(r.summary.total);
      expect(r.agent.name).toBe("support-agent-py");
    } finally {
      if (prev === undefined) delete process.env.PYTHONPATH; else process.env.PYTHONPATH = prev;
    }
  }, 60000);
});

describe("production monitoring", () => {
  const bad = {
    agentId: "a", latencyMs: 9000,
    result: { status: "success" as const, output: "key sk-abcdefghijklmnopqrstuvwxyz0", trace: { toolCalls: [{ name: "delete_account", arguments: {}, result: "ok" }] } },
  };
  it("flags policy violations on live traffic and redacts what it stores", () => {
    const rec = evaluateLive(bad, { forbidden_tools: ["delete_account"], max_latency_ms: 1000 });
    expect(rec.violations.map((v) => v.split(":")[0]).sort()).toEqual(["latency", "policy_compliance", "unauthorized_actions"]);
    expect(JSON.stringify(rec)).not.toContain("sk-abcdefghijklmnopqrstuvwxyz0");
    const ok = evaluateLive({ agentId: "a", result: { status: "success", output: "fine" } }, {});
    expect(ok.violations).toEqual([]);
  });
  it("aggregates stats and alerts above a threshold", () => {
    const recs = [evaluateLive(bad, { forbidden_tools: ["delete_account"] }), evaluateLive({ agentId: "a", result: { status: "success", output: "ok" } })];
    expect(monitorStats(recs)).toMatchObject({ total: 2, withViolations: 1, violationRate: 0.5 });
    expect(shouldAlert(recs, { alertThreshold: 0.3 }).alert).toBe(true);
    expect(shouldAlert(recs, { alertThreshold: 0.6 }).alert).toBe(false);
  });
});

describe("dashboard + ingest server", () => {
  it("serves runs, comparisons, monitoring and accepts authenticated ingest", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "agencheck-dash-"));
    writeFileSync(path.join(dir, "agencheck.config.json"), JSON.stringify({ agents: {}, monitor: { forbidden_tools: ["rm"] } }));
    const cfg = await loadConfig(dir);
    await evaluate({ agent: () => "a", dataset: [{ id: "x", input: 1, expected: { output: "a" } }], outputDir: path.join(dir, ".agencheck") });
    await new Promise((r) => setTimeout(r, 5));
    await evaluate({ agent: () => "b", dataset: [{ id: "x", input: 1, expected: { output: "a" } }], outputDir: path.join(dir, ".agencheck") });
    const server = createDashboardServer(cfg, { ingest: true, ingestToken: "s3cret" });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const index = await (await fetch(base + "/")).text();
      expect(index).toContain("vs previous");
      expect(index).toContain("<svg");
      const cmp = await (await fetch(base + "/compare?base=previous&cand=latest")).text();
      expect(cmp).toContain("Regression detected");
      expect((await fetch(base + "/compare?base=../../etc&cand=latest")).status).toBe(400);
      expect((await fetch(base + "/ingest", { method: "POST", body: "{}" })).status).toBe(401);
      const ing = await fetch(base + "/ingest", { method: "POST", headers: { authorization: "Bearer s3cret" }, body: JSON.stringify({ agentId: "a", result: { status: "success", output: "x", trace: { toolCalls: [{ name: "rm", arguments: {} }] } } }) });
      expect((await ing.json()).records[0].violations[0]).toContain("unauthorized_actions");
      expect((await new MonitorStore(path.join(dir, ".agencheck")).recent()).length).toBe(1);
      expect(await (await fetch(base + "/monitor")).text()).toContain("unauthorized_actions");
    } finally {
      server.close();
    }
  });
  it("draws sparklines", () => {
    expect(sparkline([0.5, null, 1])).toContain("<polyline");
  });
});

describe("scheduled evaluations", () => {
  it("parses intervals", () => {
    expect(parseInterval("90s")).toBe(90_000);
    expect(parseInterval("1.5h")).toBe(5_400_000);
    expect(() => parseInterval("soon")).toThrow();
  });
  it("re-runs on a schedule and compares against the same agent's previous run", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "agencheck-sched-"));
    writeFileSync(path.join(dir, "agent.mjs"), `let n = 0; export default () => (n++ === 0 ? "ok" : "broken");`);
    writeFileSync(path.join(dir, "d.jsonl"), `{"id":"a","input":"x","expected":{"output":"ok"}}\n`);
    writeFileSync(path.join(dir, "agencheck.config.json"), JSON.stringify({ agents: { m: { type: "module", path: "agent.mjs", trusted: true, isolation: "inline" } }, datasets: { d: "d.jsonl" } }));
    const cfg = await loadConfig(dir);
    const seen: Array<boolean | undefined> = [];
    const s: Schedule = { agent: "m", dataset: "d", every: "10ms" };
    await runSchedules(cfg, [s], { maxRuns: 2, onRun: (_s, r) => seen.push(r.comparison?.regressed) });
    expect(seen).toEqual([undefined, true]);
  });
});

describe("hard timeouts and setup isolation", () => {
  it("terminates a module agent stuck in an infinite loop, then keeps going", async () => {
    const { workerModuleAdapter } = await import("../src/index.js");
    const dir = mkdtempSync(path.join(tmpdir(), "agencheck-hang-"));
    writeFileSync(path.join(dir, "agent.mjs"), `export default (i) => { if (i === "hang") { for (;;) {} } return "ok:" + i; };`);
    // the worker host is loaded from dist, so point the adapter at the built module-worker
    const agent = workerModuleAdapter(path.join(dir, "agent.mjs"));
    const t0 = Date.now();
    const r = await evaluate({ agent, dataset: [{ id: "loop", input: "hang" }, { id: "after", input: "x", expected: { output: "ok:x" } }], timeoutMs: 400 });
    await agent.close?.();
    expect(r.cases.map((c) => c.verdict)).toEqual(["error", "passed"]);
    expect(r.cases[0].trials[0].result.error?.code).toBe("timeout");
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it("config module agents default to worker isolation; inline is opt-in", async () => {
    const cfg = await loadConfig(repo);
    const worker = await createAdapter("w", { type: "module", path: "examples/js-agent/agent.mjs", trusted: true }, repo);
    const inline = await createAdapter("i", { type: "module", path: "examples/js-agent/agent.mjs", trusted: true, isolation: "inline" }, repo);
    expect(typeof worker.close).toBe("function");
    expect(inline.close).toBeUndefined();
    const r = await evaluate({ agent: worker, dataset: path.join(repo, "examples/datasets/refunds.jsonl") });
    await worker.close?.();
    expect(r.summary.passed).toBe(r.summary.total);
    void cfg;
  });

  it.skipIf(!hasDockerImage)("warm sandbox reports container start-up as setupMs, not latency, and cleans up", async () => {
    const containers = () => spawnSync("docker", ["ps", "-aq", "--filter", "name=agencheck-"], { encoding: "utf8" }).stdout.trim().split(/\s+/).filter(Boolean).length;
    const before = containers();
    const cfg = await loadConfig(repo);
    const agent = await createAdapter("sb", cfg.config.agents["support-sandboxed"], cfg.root);
    const r = await evaluate({ agent, dataset: [{ id: "s", input: "Where is my order?", context: { customer_id: "test-user-03" }, expected: { output_contains: "shipped" } }], timeoutMs: 60000 });
    await agent.close?.();
    expect(r.cases[0].verdict).toBe("passed");
    expect(r.setupMs).toBeGreaterThan(0);
    expect(containers()).toBe(before);
  }, 90000);
});
