import { createInterface } from "node:readline";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadConfig, type LoadedConfig } from "../core/config.js";
import { discoverAgents, validateAgent, listDatasets, generateDataset, runFromConfig, store, inspectCase } from "../core/operations.js";
import { compareRuns } from "../core/compare/compare.js";
import { renderReport, renderComparisonMarkdown, type ReportFormat } from "../core/reports/reports.js";
import { VERSION } from "../version.js";

/**
 * MCP server (Model Context Protocol, stdio transport, newline-delimited JSON-RPC 2.0).
 *
 * Security: the MCP caller is itself an agent, so it can never authorize local execution.
 * Subprocess/module agents run only if a human marked them "trusted": true in the config.
 * Generated datasets go to .agencheck/proposed/, never into configured dataset files.
 */

interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run(args: Record<string, any>, cfg: LoadedConfig): Promise<unknown>;
}

const obj = (props: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties: props, required, additionalProperties: false });
const str = (description: string) => ({ type: "string", description });

export const TOOLS: ToolDef[] = [
  {
    name: "discover_agents",
    description: "List configured evaluation targets (agents) and likely agent entry points found in the project.",
    inputSchema: obj({}),
    run: (_a, cfg) => discoverAgents(cfg),
  },
  {
    name: "validate_agent",
    description: "Check an agent's compatibility with the Agencheck protocol. probe=true sends one request and validates the response.",
    inputSchema: obj({ agent: str("Agent id from the config"), probe: { type: "boolean" }, probe_input: { description: "Input to send when probing" } }, ["agent"]),
    run: (a, cfg) => validateAgent(cfg, a.agent, { probe: a.probe ? (a.probe_input ?? "Hello from agencheck") : undefined }),
  },
  {
    name: "list_datasets",
    description: "List configured evaluation datasets with case counts, content hashes and validation issues.",
    inputSchema: obj({}),
    run: (_a, cfg) => listDatasets(cfg),
  },
  {
    name: "generate_dataset",
    description: "Write proposed test cases to .agencheck/proposed/<name>.jsonl for human review. Each case: {input, expected?, context?, tags?, id?}. Does not modify existing datasets.",
    inputSchema: obj({ name: str("Proposed dataset name"), cases: { type: "array", items: { type: "object", required: ["input"] } } }, ["name", "cases"]),
    run: (a, cfg) => generateDataset(cfg, a.name, a.cases),
  },
  {
    name: "run_evaluation",
    description: "Run an evaluation of an agent against a dataset. Returns the run id and summary. Local-code agents must be marked trusted in the config by a human.",
    inputSchema: obj({
      agent: str("Agent id"), dataset: str("Dataset name or path"),
      metrics: { type: "array", items: { type: "string" } }, tags: { type: "array", items: { type: "string" } },
      repetitions: { type: "integer", minimum: 1 }, concurrency: { type: "integer", minimum: 1 },
    }, ["agent", "dataset"]),
    async run(a, cfg) {
      const { report, file } = await runFromConfig(cfg, { agentId: a.agent, dataset: a.dataset, metrics: a.metrics, tags: a.tags, repetitions: a.repetitions, concurrency: a.concurrency, allowExec: false });
      return {
        runId: report.runId, status: report.status, file, summary: report.summary,
        failedCases: report.cases.filter((c) => c.verdict !== "passed").map((c) => ({ caseId: c.caseId, verdict: c.verdict, why: c.failureExplanations.slice(0, 3) })),
      };
    },
  },
  {
    name: "get_evaluation_result",
    description: 'Retrieve a stored run (summary and per-case verdicts). run may be a run id, "latest" or "previous".',
    inputSchema: obj({ run: str('Run id, "latest" or "previous"') }),
    async run(a, cfg) {
      const r = await store(cfg).load(a.run ?? "latest");
      return { runId: r.runId, status: r.status, agent: r.agent, dataset: r.dataset, config: r.config, summary: r.summary, cases: r.cases.map((c) => ({ caseId: c.caseId, verdict: c.verdict, passRate: c.passRate })) };
    },
  },
  {
    name: "inspect_failure",
    description: "Examine failed cases of a run with metric explanations, tool calls and raw agent output. Omit case_id to get every non-passing case.",
    inputSchema: obj({ run: str('Run id or "latest"'), case_id: str("Case id") }),
    async run(a, cfg) {
      return inspectCase(await store(cfg).load(a.run ?? "latest"), a.case_id);
    },
  },
  {
    name: "compare_runs",
    description: "Compare two runs: pass-rate and metric deltas, latency, tokens, cost, tool usage, regressed and improved cases.",
    inputSchema: obj({ baseline: str('Baseline run (default "previous")'), candidate: str('Candidate run (default "latest")'), tolerance: { type: "number" } }),
    async run(a, cfg) {
      const st = store(cfg);
      const cmp = compareRuns(await st.load(a.baseline ?? "previous"), await st.load(a.candidate ?? "latest"), a.tolerance ?? 0);
      return { ...cmp, markdown: renderComparisonMarkdown(cmp) };
    },
  },
  {
    name: "generate_report",
    description: "Render a run report as markdown, html or json. HTML is written to .agencheck/reports/ and its path returned.",
    inputSchema: obj({ run: str('Run id or "latest"'), format: { enum: ["markdown", "html", "json"] } }),
    async run(a, cfg) {
      const st = store(cfg);
      const r = await st.load(a.run ?? "latest");
      const format = (a.format ?? "markdown") as ReportFormat;
      const body = renderReport(r, format);
      if (format === "html") {
        const file = path.join(st.dir, "reports", `${r.runId}.html`);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, body, "utf8");
        return { file };
      }
      return body;
    },
  },
];

type JsonRpc = { jsonrpc: "2.0"; id?: string | number | null; method?: string; params?: any };

export async function handleMessage(msg: JsonRpc, cwd: string, configFile?: string): Promise<object | undefined> {
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id, result });
  const error = (code: number, message: string) => ({ jsonrpc: "2.0", id: msg.id ?? null, error: { code, message } });
  if (msg.id === undefined) return undefined; // notifications (e.g. notifications/initialized)
  switch (msg.method) {
    case "initialize":
      return reply({
        protocolVersion: msg.params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "agencheck", version: VERSION },
        instructions: "Agencheck evaluates AI agents. Typical flow: discover_agents → list_datasets → run_evaluation → inspect_failure → compare_runs → generate_report.",
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === msg.params?.name);
      if (!tool) return error(-32602, `Unknown tool: ${msg.params?.name}`);
      try {
        const cfg = await loadConfig(cwd, configFile); // re-read so config edits apply without restart
        const out = await tool.run(msg.params?.arguments ?? {}, cfg);
        return reply({ content: [{ type: "text", text: typeof out === "string" ? out : JSON.stringify(out, null, 2) }] });
      } catch (e) {
        return reply({ content: [{ type: "text", text: `Error: ${(e as Error).message}` }], isError: true });
      }
    }
    default:
      return error(-32601, `Method not found: ${msg.method}`);
  }
}

export async function startMcpServer(cwd: string, configFile?: string): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = (o: object) => process.stdout.write(JSON.stringify(o) + "\n");
  console.error(`agencheck MCP server ${VERSION} ready on stdio (cwd ${cwd})`);
  for await (const line of rl) {
    if (!line.trim()) continue;
    let msg: JsonRpc;
    try {
      msg = JSON.parse(line);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      continue;
    }
    const res = await handleMessage(msg, cwd, configFile);
    if (res) send(res);
  }
}
