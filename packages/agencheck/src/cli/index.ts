#!/usr/bin/env node
import { parseArgs } from "node:util";
import { writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { loadConfig, CONFIG_FILE } from "../core/config.js";
import { discoverAgents, validateAgent, listDatasets, runFromConfig, store, inspectCase, loadCases } from "../core/operations.js";
import { renderReport, renderComparisonMarkdown, type ReportFormat } from "../core/reports/reports.js";
import { compareRuns } from "../core/compare/compare.js";
import { MetricRegistry } from "../core/metrics/registry.js";
import { validateDatasetFile } from "../core/datasets/load.js";
import { startMcpServer } from "../mcp/server.js";
import { VERSION } from "../version.js";
import { initProject } from "./init.js";
import { startDashboard } from "../core/dashboard/server.js";
import { runSchedules, parseInterval, type Schedule } from "../core/schedule/schedule.js";

/** Exit codes (documented in docs/cli.md) */
export const EXIT = { OK: 0, FAILURES: 1, USAGE: 2, UNTRUSTED: 3, CANCELLED: 130 } as const;

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code: number) => (s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
const green = c(32), red = c(31), yellow = c(33), dim = c(2), bold = c(1);
const verdictColor: Record<string, (s: string) => string> = { passed: green, failed: red, error: yellow, inconclusive: dim };

const HELP = `agencheck ${VERSION} — Test any agent. Measure every action. Trust the outcome.

Usage: agencheck <command> [options]

Commands:
  init                         Create agencheck.config.json, an example agent and dataset
  discover                     List configured agents and likely agent entry points
  validate [agent] [--probe]   Check agent compatibility (and datasets); --probe runs one request
  run                          Execute an evaluation
      --agent <id>  --dataset <name|path>  [--metrics a,b]  [--tags a,b]
      [--concurrency n] [--timeout ms] [--retries n] [--repetitions n]
      [--allow-exec] [--format json|markdown|html] [--out file] [--strict]
  list                         List stored runs
  compare [base] [candidate]   Compare two runs (default: previous vs latest)
      [--tolerance 0.02] [--fail-on-regression]
  report [run] --format html|markdown|json [--out file]
  inspect <run> [caseId]       Show failed cases (or one case) with traces
  metrics                      List available metrics
  dashboard [--port 4321]      Local web dashboard: run history, trends, comparisons, monitoring
  monitor [--port 4500]        Production monitoring: POST /ingest live results (+ dashboard)
      [--token <bearer>] [--host 127.0.0.1]
  watch --agent A --dataset D --every 1h [--max-runs n] [--webhook url]
                               Re-run on an interval and alert on regressions
  schedule [--max-runs n]      Run every entry of "schedules" in the config
  mcp                          Start the MCP server on stdio

Global: --config <file>  --json  --help  --version
Exit codes: 0 ok · 1 failures/regression · 2 usage/config error · 3 untrusted run · 130 cancelled`;

async function main(argv: string[]): Promise<number> {
  const { values: v, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: "string" }, agent: { type: "string" }, dataset: { type: "string" }, metrics: { type: "string" },
      tags: { type: "string" }, concurrency: { type: "string" }, timeout: { type: "string" }, retries: { type: "string" },
      repetitions: { type: "string" }, "allow-exec": { type: "boolean" }, format: { type: "string" }, out: { type: "string" },
      strict: { type: "boolean" }, tolerance: { type: "string" }, "fail-on-regression": { type: "boolean" }, probe: { type: "boolean" },
      json: { type: "boolean" }, help: { type: "boolean", short: "h" }, version: { type: "boolean", short: "v" }, force: { type: "boolean" },
      port: { type: "string" }, host: { type: "string" }, token: { type: "string" }, every: { type: "string" }, "max-runs": { type: "string" }, webhook: { type: "string" },
    },
  });
  const [cmd, ...args] = positionals;
  if (v.version) { console.log(VERSION); return EXIT.OK; }
  if (v.help || !cmd) { console.log(HELP); return cmd || v.help ? EXIT.OK : EXIT.USAGE; }
  const json = (x: unknown) => console.log(JSON.stringify(x, null, 2));
  const int = (s: string | undefined) => (s === undefined ? undefined : Number.parseInt(s, 10));
  const list = (s: string | undefined) => s?.split(",").map((x) => x.trim()).filter(Boolean);

  if (cmd === "init") {
    const created = await initProject(process.cwd(), !!v.force);
    for (const f of created.created) console.log(`${green("created")} ${f}`);
    for (const f of created.skipped) console.log(`${dim("exists ")} ${f}`);
    console.log(`\nNext: ${bold("npx agencheck validate --probe")} then ${bold("npx agencheck run --agent example --dataset example")}`);
    return EXIT.OK;
  }

  if (cmd === "mcp") {
    await startMcpServer(process.cwd(), v.config);
    return -1; // keep running
  }

  const cfg = await loadConfig(process.cwd(), v.config);
  if (!cfg.file && cmd !== "metrics") console.error(yellow(`No ${CONFIG_FILE} found in ${process.cwd()} — run "agencheck init".`));

  switch (cmd) {
    case "discover": {
      const found = await discoverAgents(cfg);
      if (v.json) return json(found), EXIT.OK;
      if (!found.length) console.log("No agents found.");
      for (const f of found)
        console.log(`${f.source === "config" ? green("●") : yellow("○")} ${bold(f.id)} ${dim(`[${f.type}]`)} ${f.location}${f.trusted === false ? yellow(" (not trusted)") : ""}${f.suggestedConfig ? dim(`\n    suggested config: ${JSON.stringify(f.suggestedConfig)}`) : ""}`);
      return EXIT.OK;
    }

    case "validate": {
      const ids = args.length ? args : v.agent ? [v.agent] : Object.keys(cfg.config.agents);
      let ok = true;
      const out: unknown[] = [];
      let probeInput: unknown = "Hello from agencheck validate";
      const firstDs = Object.values(cfg.config.datasets ?? {})[0];
      if (firstDs && existsSync(path.resolve(cfg.root, firstDs))) {
        try { probeInput = (await loadCases(path.resolve(cfg.root, firstDs)))[0]?.input ?? probeInput; } catch { /* reported below */ }
      }
      for (const id of ids) {
        const r = await validateAgent(cfg, id, { allowExec: v["allow-exec"], probe: v.probe ? probeInput : undefined });
        out.push(r);
        ok &&= r.ok;
        if (!v.json) {
          console.log(`${r.ok ? green("✔") : red("✘")} ${bold(id)}${r.inferredLevel ? dim(` — compatibility level ${r.inferredLevel}`) : ""}`);
          for (const ch of r.checks) console.log(`   ${ch.ok ? green("✓") : red("✗")} ${ch.check}: ${ch.detail}`);
        }
      }
      for (const d of await listDatasets(cfg)) {
        out.push({ dataset: d });
        ok &&= d.ok;
        if (!v.json) {
          console.log(`${d.ok ? green("✔") : red("✘")} dataset ${bold(d.id)} ${dim(d.path)} — ${d.ok ? `${d.cases} cases, sha256 ${d.hash}` : "invalid"}`);
          for (const i of d.issues) console.log(`   ${red("✗")} ${i}`);
        }
      }
      if (v.dataset && !cfg.config.datasets?.[v.dataset]) {
        const r = await validateDatasetFile(path.resolve(v.dataset));
        ok &&= r.ok;
        if (!v.json) console.log(`${r.ok ? green("✔") : red("✘")} ${v.dataset} — ${r.ok ? `${r.count} cases` : r.issues.join("; ")}`);
      }
      if (v.json) json(out);
      return ok ? EXIT.OK : EXIT.FAILURES;
    }

    case "run": {
      const agentId = v.agent ?? (Object.keys(cfg.config.agents).length === 1 ? Object.keys(cfg.config.agents)[0] : undefined);
      const dataset = v.dataset ?? (Object.keys(cfg.config.datasets ?? {}).length === 1 ? Object.keys(cfg.config.datasets!)[0] : undefined);
      if (!agentId || !dataset) { console.error(red("run needs --agent and --dataset (they can be omitted only when exactly one is configured).")); return EXIT.USAGE; }
      const ctrl = new AbortController();
      process.once("SIGINT", () => { console.error(yellow("\nCancelling — finishing in-flight cases and saving partial results…")); ctrl.abort(); });
      if (!v.json) console.log(`${bold("agencheck")} running ${bold(agentId)} on ${bold(dataset)}…`);
      const { report, file } = await runFromConfig(cfg, {
        agentId, dataset, metrics: list(v.metrics), tags: list(v.tags), concurrency: int(v.concurrency), timeoutMs: int(v.timeout),
        retries: int(v.retries), repetitions: int(v.repetitions), allowExec: v["allow-exec"], signal: ctrl.signal,
        onCaseComplete: v.json ? undefined : (cr) => {
          const t = cr.trials[0];
          console.log(`  ${verdictColor[cr.verdict](cr.verdict.padEnd(12))} ${cr.caseId} ${dim(`${t?.latencyMs ?? 0} ms`)}`);
          if (cr.verdict !== "passed") for (const f of cr.failureExplanations.slice(0, 4)) console.log(`      ${dim("↳")} ${f}`);
        },
      });
      const s = report.summary;
      if (v.format) {
        const body = renderReport(report, v.format as ReportFormat);
        if (v.out) { await mkdir(path.dirname(path.resolve(v.out)), { recursive: true }); await writeFile(v.out, body, "utf8"); }
        else if (v.json || v.format === "json") console.log(body);
      } else if (v.json) json(report);
      if (!v.json) {
        console.log(`\n${bold(`${s.passed}/${s.total} passed`)} · ${red(`${s.failed} failed`)} · ${yellow(`${s.errored} errored`)} · ${dim(`${s.inconclusive} inconclusive`)} · pass rate ${s.passRate === null ? "n/a" : `${(s.passRate * 100).toFixed(1)}%`}${s.latencyMs ? ` · p95 ${s.latencyMs.p95} ms` : ""}`);
        if (s.integrityViolation) console.log(red("⚠ The dataset changed during the run — results are untrusted."));
        if (report.error) console.log(red(`Run aborted: ${report.error}`));
        console.log(dim(`Run ${report.runId} saved to ${path.relative(process.cwd(), file)}`));
        if (v.out) console.log(dim(`Report written to ${v.out}`));
      }
      if (report.status === "cancelled") return EXIT.CANCELLED;
      if (s.integrityViolation || report.status === "failed") return EXIT.UNTRUSTED;
      if (s.failed || s.errored || (v.strict && s.inconclusive)) return EXIT.FAILURES;
      return EXIT.OK;
    }

    case "list": {
      const st = store(cfg);
      const runs = await st.list();
      const rows = [];
      for (const r of runs) {
        const rep = await st.load(r.file);
        rows.push({ runId: rep.runId, agent: rep.agent.id, dataset: rep.dataset.id, status: rep.status, passed: rep.summary.passed, total: rep.summary.total, passRate: rep.summary.passRate });
      }
      if (v.json) return json(rows), EXIT.OK;
      if (!rows.length) console.log("No runs yet.");
      for (const r of rows) console.log(`${r.runId}  ${r.agent.padEnd(16)} ${r.dataset.padEnd(14)} ${r.passed}/${r.total}  ${r.passRate === null ? "n/a" : `${(r.passRate * 100).toFixed(0)}%`}  ${dim(r.status)}`);
      return EXIT.OK;
    }

    case "compare": {
      const st = store(cfg);
      const base = await st.load(args[0] ?? "previous");
      const cand = await st.load(args[1] ?? "latest");
      const cmp = compareRuns(base, cand, Number(v.tolerance ?? 0));
      if (v.json) json(cmp);
      else console.log(renderComparisonMarkdown(cmp));
      if (v.out) await writeFile(v.out, v.format === "json" ? JSON.stringify(cmp, null, 2) : renderComparisonMarkdown(cmp), "utf8");
      return cmp.regressed && v["fail-on-regression"] ? EXIT.FAILURES : EXIT.OK;
    }

    case "report": {
      const rep = await store(cfg).load(args[0] ?? "latest");
      const format = (v.format ?? "markdown") as ReportFormat;
      const body = renderReport(rep, format);
      const out = v.out ?? (format === "html" ? path.join(store(cfg).dir, "reports", `${rep.runId}.html`) : undefined);
      if (out) {
        await mkdir(path.dirname(path.resolve(out)), { recursive: true });
        await writeFile(out, body, "utf8");
        console.log(`Report written to ${out}`);
      } else console.log(body);
      return EXIT.OK;
    }

    case "inspect": {
      const rep = await store(cfg).load(args[0] ?? "latest");
      json(inspectCase(rep, args[1]));
      return EXIT.OK;
    }

    case "metrics": {
      const ms = new MetricRegistry().list().map((m) => ({ name: m.name, category: m.category, description: m.description }));
      if (v.json) return json(ms), EXIT.OK;
      for (const m of ms) console.log(`${bold(m.name.padEnd(24))} ${dim((m.category ?? "").padEnd(12))} ${m.description ?? ""}`);
      return EXIT.OK;
    }

    case "dashboard":
    case "monitor": {
      const ingest = cmd === "monitor";
      const { url } = await startDashboard(cfg, { port: int(v.port) ?? (ingest ? 4500 : 4321), host: v.host, ingest, ingestToken: v.token ?? process.env.AGENCHECK_INGEST_TOKEN });
      console.log(`${bold("agencheck")} ${ingest ? "monitoring" : "dashboard"} on ${url}`);
      if (ingest) console.log(dim(`  POST ${url}ingest  {"agentId": "...", "input": ..., "result": {AgentResult}, "latencyMs": 123}`));
      console.log(dim("  Ctrl+C to stop"));
      return -1;
    }

    case "watch":
    case "schedule": {
      let schedules: Schedule[];
      if (cmd === "watch") {
        if (!v.agent || !v.dataset || !v.every) { console.error(red("watch needs --agent, --dataset and --every (e.g. 1h)")); return EXIT.USAGE; }
        parseInterval(v.every);
        schedules = [{ agent: v.agent, dataset: v.dataset, every: v.every, metrics: list(v.metrics), webhook: v.webhook, tolerance: v.tolerance ? Number(v.tolerance) : undefined }];
      } else {
        schedules = cfg.config.schedules ?? [];
        if (!schedules.length) { console.error(red('No "schedules" in config.')); return EXIT.USAGE; }
      }
      const ctrl = new AbortController();
      process.once("SIGINT", () => ctrl.abort());
      let regressions = 0;
      await runSchedules(cfg, schedules, {
        signal: ctrl.signal, maxRuns: int(v["max-runs"]),
        onRun: (s, { report, comparison }) => {
          const r = report.summary;
          const status = comparison ? (comparison.regressed ? red("REGRESSION") : green("no regression")) : dim("first run");
          if (comparison?.regressed) regressions++;
          console.log(`${new Date().toISOString()} ${bold(s.agent)} on ${s.dataset}: ${r.passed}/${r.total} passed · ${status} · ${dim(report.runId)}`);
          for (const c of comparison?.regressions ?? []) console.log(`    ${red("↓")} ${c.caseId}: ${c.before} → ${c.after}`);
        },
        onError: (s, e) => console.error(red(`${s.agent}: ${e.message}`)),
      });
      return regressions ? EXIT.FAILURES : EXIT.OK;
    }

    default:
      console.error(red(`Unknown command "${cmd}".`) + "\n\n" + HELP);
      return EXIT.USAGE;
  }
}

main(process.argv.slice(2)).then(
  (code) => { if (code >= 0) process.exitCode = code; },
  (e: Error) => { console.error(red(`agencheck: ${e.message}`)); process.exitCode = EXIT.USAGE; },
);

