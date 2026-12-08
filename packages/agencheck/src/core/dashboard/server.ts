import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { LoadedConfig } from "../config.js";
import { store } from "../operations.js";
import { renderHtml } from "../reports/reports.js";
import { compareRuns, type Comparison } from "../compare/compare.js";
import type { RunReport } from "../runner/types.js";
import { evaluateLive, monitorStats, MonitorStore, postWebhook, shouldAlert, type MonitorEvent, type MonitorPolicy } from "../monitor/monitor.js";
import { VERSION } from "../../version.js";

/**
 * Local dashboard (PRD P2 "hosted dashboard", local-first edition) and optional production-monitoring ingest.
 * Binds to 127.0.0.1 by default. No external assets, no telemetry.
 */
export interface ServerOptions {
  port?: number;
  host?: string;
  /** Enable POST /ingest for production monitoring. */
  ingest?: boolean;
  /** Required `authorization: Bearer <token>` for /ingest when set. */
  ingestToken?: string;
}

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const pct = (v: number | null | undefined) => (v === null || v === undefined ? "n/a" : `${(v * 100).toFixed(1)}%`);

const STYLE = `:root{color-scheme:light dark;--fg:#1f2328;--muted:#57606a;--bg:#fff;--card:#f6f8fa;--line:#d0d7de;--accent:#2f81f7}
@media (prefers-color-scheme:dark){:root{--fg:#e6edf3;--muted:#8d96a0;--bg:#0d1117;--card:#161b22;--line:#30363d}}
body{font:14px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;color:var(--fg);background:var(--bg);max-width:1100px;margin:2rem auto;padding:0 1rem}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}.muted{color:var(--muted)}
table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid var(--line);padding:.4rem .5rem;text-align:left}
.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:1rem;margin:1rem 0}
.good{color:#1a7f37}.bad{color:#cf222e}.warn{color:#9a6700}nav a{margin-right:1rem}`;

function page(title: string, body: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} — Agencheck</title><style>${STYLE}</style></head>
<body><nav><b>Agencheck</b> <a href="/">Runs</a><a href="/monitor">Monitoring</a><span class="muted">v${VERSION}</span></nav>${body}</body></html>`;
}

/** Inline SVG sparkline of pass rates (oldest → newest). */
export function sparkline(values: Array<number | null>, w = 160, h = 32): string {
  const pts = values.map((v, i) => [values.length === 1 ? w / 2 : (i / (values.length - 1)) * (w - 4) + 2, v === null ? null : h - 2 - v * (h - 4)] as const);
  const line = pts.filter(([, y]) => y !== null).map(([x, y]) => `${x.toFixed(1)},${(y as number).toFixed(1)}`).join(" ");
  const dots = pts.filter(([, y]) => y !== null).map(([x, y]) => `<circle cx="${x.toFixed(1)}" cy="${(y as number).toFixed(1)}" r="2" fill="currentColor"/>`).join("");
  return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="pass-rate trend" style="color:var(--accent)"><polyline points="${line}" fill="none" stroke="currentColor" stroke-width="1.5"/>${dots}</svg>`;
}

function comparisonHtml(c: Comparison): string {
  const row = (label: string, b: string, a: string, d: number | null, higherIsBetter = true) =>
    `<tr><td>${esc(label)}</td><td>${b}</td><td>${a}</td><td class="${d === null || d === 0 ? "" : (d > 0) === higherIsBetter ? "good" : "bad"}">${d === null ? "n/a" : (d > 0 ? "+" : "") + d.toFixed(3)}</td></tr>`;
  return `<h1>Comparison</h1><p class="muted"><a href="/runs/${esc(c.baseline)}">${esc(c.baseline)}</a> → <a href="/runs/${esc(c.candidate)}">${esc(c.candidate)}</a>${c.sameDataset ? "" : " · ⚠ datasets differ"}</p>
<h2 class="${c.regressed ? "bad" : "good"}">${c.regressed ? "Regression detected" : "No regression"}</h2>
<table><tr><th></th><th>Baseline</th><th>Candidate</th><th>Δ</th></tr>
${row("Pass rate", pct(c.passRate.before), pct(c.passRate.after), c.passRate.delta)}
${row("Mean latency (ms)", String(c.latencyMeanMs.before ?? "n/a"), String(c.latencyMeanMs.after ?? "n/a"), c.latencyMeanMs.delta, false)}
${row("Tokens", String(c.tokens.before ?? "n/a"), String(c.tokens.after ?? "n/a"), c.tokens.delta, false)}
${c.metrics.map((m) => row(m.metric, m.before?.toFixed(3) ?? "n/a", m.after?.toFixed(3) ?? "n/a", m.delta)).join("")}</table>
${c.regressions.length ? `<h3>Regressed cases</h3><ul>${c.regressions.map((r) => `<li><code>${esc(r.caseId)}</code>: ${esc(r.before)} → <span class="bad">${esc(r.after)}</span></li>`).join("")}</ul>` : ""}
${c.improvements.length ? `<h3>Improved cases</h3><ul>${c.improvements.map((r) => `<li><code>${esc(r.caseId)}</code>: ${esc(r.before)} → <span class="good">${esc(r.after)}</span></li>`).join("")}</ul>` : ""}`;
}

async function indexHtml(cfg: LoadedConfig): Promise<string> {
  const st = store(cfg);
  const reports: RunReport[] = [];
  for (const r of await st.list()) {
    try { reports.push(await st.load(r.file)); } catch { /* skip unreadable */ }
  }
  if (!reports.length) return page("Runs", `<h1>Runs</h1><p>No runs yet. Try <code>agencheck run --agent &lt;id&gt; --dataset &lt;name&gt;</code>.</p>`);
  const groups = new Map<string, RunReport[]>();
  for (const r of reports) {
    const k = `${r.agent.id} · ${r.dataset.id}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const sections = [...groups.entries()].map(([k, rs]) => {
    const latest = rs[rs.length - 1];
    const rows = [...rs].reverse().map((r, i, arr) => {
      const prev = arr[i + 1];
      const s = r.summary;
      return `<tr><td><a href="/runs/${esc(r.runId)}">${esc(r.runId)}</a></td><td>${esc(r.agent.version ?? "")}</td><td>${s.passed}/${s.total}</td><td>${pct(s.passRate)}</td><td>${s.latencyMs?.p95 ?? "n/a"} ms</td><td>${esc(r.status)}${s.integrityViolation ? ' <span class="bad">untrusted</span>' : ""}</td><td>${prev ? `<a href="/compare?base=${esc(prev.runId)}&cand=${esc(r.runId)}">vs previous</a>` : ""}</td></tr>`;
    }).join("");
    return `<div class="card"><h2 style="margin:0">${esc(k)}</h2><p class="muted">${rs.length} run(s) · latest ${pct(latest.summary.passRate)} ${sparkline(rs.map((r) => r.summary.passRate))}</p>
<table><tr><th>Run</th><th>Version</th><th>Passed</th><th>Pass rate</th><th>p95</th><th>Status</th><th></th></tr>${rows}</table></div>`;
  }).join("");
  return page("Runs", `<h1>Runs</h1>${sections}`);
}

async function monitorHtml(cfg: LoadedConfig): Promise<string> {
  const recs = await new MonitorStore(store(cfg).dir).recent(500);
  const s = monitorStats(recs);
  const recent = recs.slice(-50).reverse().map((r) => `<tr><td>${esc(r.timestamp)}</td><td>${esc(r.agentId)}</td><td>${esc(r.status)}</td><td>${esc(r.toolCalls.join(", "))}</td><td class="${r.violations.length ? "bad" : "good"}">${r.violations.length ? esc(r.violations.join("; ")) : "ok"}</td></tr>`).join("");
  return page("Monitoring", `<h1>Production monitoring</h1>
<div class="card">Events: <b>${s.total}</b> · with violations: <b class="${s.withViolations ? "bad" : "good"}">${s.withViolations}</b> (${pct(s.violationRate)}) · agent errors: <b>${s.errors}</b> · latency p95: <b>${s.latencyP95 ?? "n/a"} ms</b></div>
${Object.keys(s.byViolation).length ? `<h3>By violation</h3><ul>${Object.entries(s.byViolation).map(([k, n]) => `<li>${esc(k)}: ${n}</li>`).join("")}</ul>` : ""}
<h3>Recent events</h3>${recs.length ? `<table><tr><th>Time</th><th>Agent</th><th>Status</th><th>Tools</th><th>Violations</th></tr>${recent}</table>` : `<p class="muted">No events. Start <code>agencheck monitor</code> and POST to <code>/ingest</code>.</p>`}`);
}

function send(res: ServerResponse, code: number, body: string, type = "text/html; charset=utf-8") {
  res.writeHead(code, { "content-type": type, "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:" });
  res.end(body);
}

async function readBody(req: IncomingMessage, limit = 2 * 1024 * 1024): Promise<string> {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > limit) throw new Error("payload too large");
  }
  return body;
}

export function createDashboardServer(cfg: LoadedConfig, opts: ServerOptions = {}): Server {
  const policy: MonitorPolicy = (cfg.config as { monitor?: MonitorPolicy }).monitor ?? {};
  const mstore = new MonitorStore(store(cfg).dir);
  let alerting = false;
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "POST" && url.pathname === "/ingest") {
        if (!opts.ingest) return send(res, 404, "ingest disabled", "text/plain");
        if (opts.ingestToken && req.headers.authorization !== `Bearer ${opts.ingestToken}`) return send(res, 401, "unauthorized", "text/plain");
        const raw = JSON.parse(await readBody(req)) as MonitorEvent | MonitorEvent[];
        const events = Array.isArray(raw) ? raw : [raw];
        const records = [];
        for (const ev of events) {
          if (!ev || typeof ev.agentId !== "string" || !ev.result) return send(res, 400, JSON.stringify({ error: "each event needs agentId and result" }), "application/json");
          const rec = evaluateLive(ev, policy, cfg.config.redactFields);
          await mstore.append(rec);
          records.push({ timestamp: rec.timestamp, violations: rec.violations });
        }
        const a = shouldAlert(await mstore.recent(policy.window ?? 50), policy);
        if (a.alert && !alerting && policy.webhook) await postWebhook(policy.webhook, { event: "violation_rate", rate: a.rate, threshold: policy.alertThreshold });
        alerting = a.alert;
        return send(res, 200, JSON.stringify({ accepted: records.length, records, alert: a.alert, violationRate: a.rate }), "application/json");
      }
      if (req.method !== "GET") return send(res, 405, "method not allowed", "text/plain");
      if (url.pathname === "/") return send(res, 200, await indexHtml(cfg));
      if (url.pathname === "/monitor") return send(res, 200, await monitorHtml(cfg));
      if (url.pathname === "/api/runs") {
        const st = store(cfg);
        const out = [];
        for (const r of await st.list()) { const rep = await st.load(r.file); out.push({ runId: rep.runId, agent: rep.agent, dataset: rep.dataset, status: rep.status, summary: rep.summary }); }
        return send(res, 200, JSON.stringify(out), "application/json");
      }
      if (url.pathname === "/api/monitor") return send(res, 200, JSON.stringify(monitorStats(await mstore.recent(1000))), "application/json");
      const run = /^\/runs\/(run-[\w-]+)$/.exec(url.pathname);
      if (run) {
        const html = renderHtml(await store(cfg).load(run[1]));
        return send(res, 200, html.replace("<body>", `<body><nav style="margin-bottom:1rem"><a href="/">← all runs</a></nav>`));
      }
      if (url.pathname === "/compare") {
        const st = store(cfg);
        const base = url.searchParams.get("base") ?? "previous", cand = url.searchParams.get("cand") ?? "latest";
        if (![base, cand].every((x) => /^(run-[\w-]+|latest|previous)$/.test(x))) return send(res, 400, "bad run id", "text/plain");
        return send(res, 200, page("Compare", comparisonHtml(compareRuns(await st.load(base), await st.load(cand)))));
      }
      send(res, 404, page("Not found", "<h1>Not found</h1>"));
    } catch (e) {
      send(res, 500, page("Error", `<h1>Error</h1><pre>${esc((e as Error).message)}</pre>`));
    }
  });
}

export async function startDashboard(cfg: LoadedConfig, opts: ServerOptions = {}): Promise<{ server: Server; url: string }> {
  const server = createDashboardServer(cfg, opts);
  const host = opts.host ?? "127.0.0.1";
  await new Promise<void>((resolve) => server.listen(opts.port ?? 4321, host, resolve));
  const addr = server.address() as { port: number };
  return { server, url: `http://${host}:${addr.port}/` };
}
