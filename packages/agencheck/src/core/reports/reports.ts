import type { RunReport } from "../runner/types.js";
import type { Comparison } from "../compare/compare.js";

export type ReportFormat = "json" | "markdown" | "html";

const fmtPct = (v: number | null | undefined) => (v === null || v === undefined ? "n/a" : `${(v * 100).toFixed(1)}%`);
const fmtNum = (v: number | null | undefined, digits = 3) => (v === null || v === undefined ? "n/a" : Number(v.toFixed(digits)).toString());
const signed = (v: number | null, f: (n: number) => string) => (v === null ? "n/a" : `${v >= 0 ? "+" : ""}${f(v)}`);
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const mdCell = (s: unknown) => String(s ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

export function renderJson(report: RunReport): string {
  return JSON.stringify(report, null, 2);
}

export function renderMarkdown(r: RunReport): string {
  const s = r.summary;
  const lines: string[] = [];
  lines.push(`# Agencheck report — ${r.agent.name ?? r.agent.id}`);
  lines.push("");
  lines.push(`| | |\n|---|---|`);
  lines.push(`| Run ID | \`${r.runId}\` (${r.status}) |`);
  lines.push(`| Agent | ${mdCell(r.agent.id)}${r.agent.version ? ` v${r.agent.version}` : ""}${r.agent.framework ? ` (${r.agent.framework})` : ""} |`);
  lines.push(`| Dataset | ${mdCell(r.dataset.id)} · ${r.dataset.caseCount} cases · sha256 \`${r.dataset.hash.slice(0, 12)}\` |`);
  lines.push(`| Config | metrics: ${Array.isArray(r.config.metrics) ? r.config.metrics.join(", ") : "auto"} · concurrency ${r.config.concurrency} · timeout ${r.config.timeoutMs} ms · retries ${r.config.retries} · repetitions ${r.config.repetitions} |`);
  lines.push(`| Duration | ${r.durationMs} ms${r.setupMs !== undefined ? ` (+ setup ${r.setupMs} ms, excluded from latency)` : ""} |`);
  if (s.integrityViolation) lines.push(`| ⚠ Integrity | **The dataset file changed during the run. Results are untrusted.** |`);
  lines.push("");
  lines.push(`## Summary`);
  lines.push("");
  lines.push(`**${s.passed}/${s.total} passed** · ${s.failed} failed · ${s.inconclusive} inconclusive · ${s.errored} errored · pass rate ${fmtPct(s.passRate)}`);
  lines.push("");
  const perf: string[] = [];
  if (s.latencyMs) perf.push(`latency mean ${s.latencyMs.mean} ms / p95 ${s.latencyMs.p95} ms`);
  perf.push(s.tokens ? `tokens ${s.tokens.totalTokens}` : "tokens: not reported");
  perf.push(s.costUsd !== null ? `cost $${s.costUsd.toFixed(4)}` : "cost: not reported");
  if (s.judgeCostUsd !== null) perf.push(`judge cost $${s.judgeCostUsd.toFixed(4)}`);
  lines.push(perf.join(" · "));
  lines.push("");
  lines.push(`## Metrics`);
  lines.push("");
  lines.push(`| Metric | Mean score | Passed | Failed | Not evaluable | Errors |\n|---|---|---|---|---|---|`);
  for (const [name, m] of Object.entries(s.metrics)) lines.push(`| ${name} | ${fmtNum(m.meanScore)} | ${m.passed} | ${m.failed} | ${m.notEvaluable} | ${m.errors} |`);
  if (Object.keys(s.toolUsage).length) {
    lines.push("");
    lines.push(`**Tool usage:** ${Object.entries(s.toolUsage).map(([t, n]) => `${t} ×${n}`).join(", ")}`);
  }
  const bad = r.cases.filter((c) => c.verdict !== "passed");
  if (bad.length) {
    lines.push("");
    lines.push(`## Failed, errored and inconclusive cases`);
    for (const c of bad) {
      lines.push("");
      lines.push(`### ${c.verdict.toUpperCase()} — \`${c.caseId}\``);
      if (c.tags.length) lines.push(`Tags: ${c.tags.join(", ")}`);
      for (const f of c.failureExplanations) lines.push(`- ${f}`);
      if (c.verdict === "inconclusive") {
        const ne = Object.entries(c.trials[0]?.metrics ?? {}).filter(([, m]) => m.status === "not_evaluable");
        for (const [n, m] of ne) lines.push(`- ${n}: not evaluable — ${m.explanation}`);
      }
      lines.push(`- Trace: \`${r.runId}.json${c.traceRef}\``);
    }
  }
  if (s.failurePatterns.length) {
    lines.push("");
    lines.push(`## Failure patterns`);
    lines.push("");
    for (const p of s.failurePatterns) lines.push(`- **${p.metric}** failed ${p.count}× — e.g. ${p.example}`);
  }
  lines.push("");
  lines.push(`<sub>agencheck ${r.environment.agencheckVersion} · ${r.environment.platform} · node ${r.environment.node}</sub>`);
  return lines.join("\n") + "\n";
}

const VERDICT_COLORS: Record<string, string> = { passed: "#1a7f37", failed: "#cf222e", error: "#9a6700", inconclusive: "#57606a" };

export function renderHtml(r: RunReport): string {
  const s = r.summary;
  const pill = (v: string) => `<span class="pill" style="background:${VERDICT_COLORS[v] ?? "#57606a"}">${esc(v)}</span>`;
  const metricRows = Object.entries(s.metrics).map(([n, m]) => {
    const pct = m.meanScore === null ? 0 : Math.round(m.meanScore * 100);
    return `<tr><td>${esc(n)}</td><td><div class="bar"><span style="width:${pct}%"></span></div> ${fmtNum(m.meanScore)}</td><td>${m.passed}</td><td>${m.failed}</td><td>${m.notEvaluable}</td><td>${m.errors}</td></tr>`;
  }).join("");
  const caseRows = r.cases.map((c) => {
    const t = c.trials[0];
    const metrics = Object.entries(t?.metrics ?? {}).map(([n, m]) => `<li>${pill(m.status === "not_evaluable" ? "inconclusive" : m.status === "error" ? "error" : m.status)} <b>${esc(n)}</b>${typeof m.score === "number" ? ` (${fmtNum(m.score, 2)})` : ""} — ${esc(m.explanation)}</li>`).join("");
    const tools = t?.trace.available ? (t.trace.toolCalls.map((tc) => `<code>${esc(tc.name)}(${esc(JSON.stringify(tc.arguments ?? {}))})</code> → ${esc(tc.status)}`).join("<br>") || "<i>no tool calls</i>") : "<i>no trace provided</i>";
    return `<details${c.verdict !== "passed" ? " open" : ""}><summary>${pill(c.verdict)} <b>${esc(c.caseId)}</b> <span class="muted">${esc(c.tags.join(", "))} · ${t?.latencyMs ?? 0} ms${c.trials.length > 1 ? ` · ${Math.round(c.passRate * 100)}% of ${c.trials.length} trials` : ""}</span></summary>
<div class="grid"><div><h4>Input</h4><pre>${esc(JSON.stringify(t?.request.input, null, 2))}</pre><h4>Output</h4><pre>${esc(t?.result.status === "error" ? JSON.stringify(t.result.error, null, 2) : typeof t?.result.output === "string" ? t.result.output : JSON.stringify(t?.result.output, null, 2))}</pre></div>
<div><h4>Metrics</h4><ul>${metrics}</ul><h4>Tool calls</h4><p>${tools}</p></div></div></details>`;
  }).join("\n");
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Agencheck — ${esc(r.runId)}</title>
<style>
:root{color-scheme:light dark;--fg:#1f2328;--muted:#57606a;--bg:#fff;--card:#f6f8fa;--line:#d0d7de}
@media (prefers-color-scheme:dark){:root{--fg:#e6edf3;--muted:#8d96a0;--bg:#0d1117;--card:#161b22;--line:#30363d}}
body{font:14px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;color:var(--fg);background:var(--bg);max-width:1100px;margin:2rem auto;padding:0 1rem}
h1{margin:0 0 .25rem}.muted{color:var(--muted)}.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:.75rem;margin:1.25rem 0}
.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:.75rem}.card b{display:block;font-size:1.6rem}
table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid var(--line);padding:.4rem .5rem;text-align:left}
.bar{display:inline-block;width:90px;height:8px;background:var(--line);border-radius:4px;vertical-align:middle}.bar span{display:block;height:100%;background:#2f81f7;border-radius:4px}
.pill{color:#fff;border-radius:999px;padding:.05rem .5rem;font-size:.75rem;text-transform:uppercase}
details{border:1px solid var(--line);border-radius:8px;margin:.5rem 0;padding:.5rem .75rem;background:var(--card)}summary{cursor:pointer}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:1rem}@media(max-width:800px){.grid{grid-template-columns:1fr}}
pre{white-space:pre-wrap;word-break:break-word;background:var(--bg);border:1px solid var(--line);border-radius:6px;padding:.5rem;max-height:260px;overflow:auto}
.warn{background:#9a6700;color:#fff;padding:.75rem;border-radius:8px}
</style></head><body>
<h1>Agencheck report</h1>
<div class="muted">${esc(r.agent.name ?? r.agent.id)}${r.agent.version ? ` v${esc(r.agent.version)}` : ""} · dataset <b>${esc(r.dataset.id)}</b> (sha256 ${esc(r.dataset.hash.slice(0, 12))}) · run <code>${esc(r.runId)}</code> · ${esc(r.status)} · ${esc(r.startedAt)}</div>
${s.integrityViolation ? `<p class="warn">The dataset file changed during the run. These results are untrusted.</p>` : ""}
<div class="cards">
<div class="card"><span class="muted">Pass rate</span><b>${fmtPct(s.passRate)}</b></div>
<div class="card"><span class="muted">Passed</span><b style="color:${VERDICT_COLORS.passed}">${s.passed}</b></div>
<div class="card"><span class="muted">Failed</span><b style="color:${VERDICT_COLORS.failed}">${s.failed}</b></div>
<div class="card"><span class="muted">Errored</span><b style="color:${VERDICT_COLORS.error}">${s.errored}</b></div>
<div class="card"><span class="muted">Inconclusive</span><b>${s.inconclusive}</b></div>
<div class="card"><span class="muted">Latency p95</span><b>${s.latencyMs ? `${s.latencyMs.p95} ms` : "n/a"}</b></div>
<div class="card"><span class="muted">Tokens</span><b>${s.tokens?.totalTokens ?? "n/a"}</b></div>
<div class="card"><span class="muted">Cost</span><b>${s.costUsd !== null ? `$${s.costUsd.toFixed(4)}` : "n/a"}</b></div>
</div>
<h2>Metrics</h2><table><thead><tr><th>Metric</th><th>Mean score</th><th>Passed</th><th>Failed</th><th>Not evaluable</th><th>Errors</th></tr></thead><tbody>${metricRows}</tbody></table>
<h2>Cases</h2>${caseRows}
<p class="muted">agencheck ${esc(r.environment.agencheckVersion)} · ${esc(r.environment.platform)} · concurrency ${r.config.concurrency} · timeout ${r.config.timeoutMs} ms · repetitions ${r.config.repetitions}</p>
</body></html>
`;
}

export function renderReport(report: RunReport, format: ReportFormat): string {
  if (format === "json") return renderJson(report);
  if (format === "markdown") return renderMarkdown(report);
  if (format === "html") return renderHtml(report);
  throw new Error(`Unknown report format "${format}" (json | markdown | html)`);
}

export function renderComparisonMarkdown(c: Comparison): string {
  const L: string[] = [];
  L.push(`# Run comparison`);
  L.push("");
  L.push(`Baseline \`${c.baseline}\` → candidate \`${c.candidate}\`${c.sameDataset ? "" : " — ⚠ datasets differ (hash mismatch)"}`);
  L.push("");
  L.push(`**${c.regressed ? "❌ REGRESSION DETECTED" : "✅ No regression"}**`);
  L.push("");
  L.push(`| | Baseline | Candidate | Δ |\n|---|---|---|---|`);
  L.push(`| Pass rate | ${fmtPct(c.passRate.before)} | ${fmtPct(c.passRate.after)} | ${signed(c.passRate.delta, (n) => `${(n * 100).toFixed(1)} pts`)} |`);
  L.push(`| Mean latency | ${c.latencyMeanMs.before ?? "n/a"} ms | ${c.latencyMeanMs.after ?? "n/a"} ms | ${signed(c.latencyMeanMs.delta, (n) => `${n} ms`)} |`);
  L.push(`| Tokens | ${c.tokens.before ?? "n/a"} | ${c.tokens.after ?? "n/a"} | ${signed(c.tokens.delta, String)} |`);
  L.push(`| Cost | ${c.costUsd.before ?? "n/a"} | ${c.costUsd.after ?? "n/a"} | ${signed(c.costUsd.delta, (n) => `$${n.toFixed(4)}`)} |`);
  for (const m of c.metrics) L.push(`| ${m.metric} | ${fmtNum(m.before)} | ${fmtNum(m.after)} | ${signed(m.delta, (n) => n.toFixed(3))} |`);
  if (c.regressions.length) { L.push(""); L.push(`## Regressions`); for (const r of c.regressions) L.push(`- \`${r.caseId}\`: ${r.before} → ${r.after}`); }
  if (c.improvements.length) { L.push(""); L.push(`## Improvements`); for (const r of c.improvements) L.push(`- \`${r.caseId}\`: ${r.before} → ${r.after}`); }
  if (c.toolUsage.some((t) => t.before !== t.after)) {
    L.push(""); L.push(`## Tool usage changes`);
    for (const t of c.toolUsage.filter((t) => t.before !== t.after)) L.push(`- ${t.tool}: ${t.before} → ${t.after}`);
  }
  if (c.newFailurePatterns.length) { L.push(""); L.push(`New failure patterns: ${c.newFailurePatterns.join(", ")}`); }
  return L.join("\n") + "\n";
}
