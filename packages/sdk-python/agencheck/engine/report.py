"""Markdown report and run comparison for the Python engine (same layout as the TS renderers)."""
from __future__ import annotations

from typing import Any, Dict, List, Optional


def _pct(v: Optional[float]) -> str:
    return "n/a" if v is None else f"{v * 100:.1f}%"


def _num(v: Optional[float]) -> str:
    return "n/a" if v is None else f"{v:.3f}".rstrip("0").rstrip(".")


def render_markdown(r: Dict[str, Any]) -> str:
    s = r["summary"]
    a, d, c = r["agent"], r["dataset"], r["config"]
    L = [f"# Agencheck report — {a.get('name') or a['id']}", "", "| | |", "|---|---|",
         f"| Run ID | `{r['runId']}` ({r['status']}) |",
         f"| Agent | {a['id']}{' v' + a['version'] if a.get('version') else ''} |",
         f"| Dataset | {d['id']} · {d['caseCount']} cases · sha256 `{d['hash'][:12]}` |",
         f"| Config | metrics: {', '.join(c['metrics']) if isinstance(c['metrics'], list) else 'auto'} · concurrency {c['concurrency']} · timeout {c['timeoutMs']} ms |",
         f"| Duration | {r['durationMs']} ms |"]
    if s["integrityViolation"]:
        L.append("| ⚠ Integrity | **The dataset file changed during the run. Results are untrusted.** |")
    L += ["", "## Summary", "",
          f"**{s['passed']}/{s['total']} passed** · {s['failed']} failed · {s['inconclusive']} inconclusive · {s['errored']} errored · pass rate {_pct(s['passRate'])}",
          "", "## Metrics", "", "| Metric | Mean score | Passed | Failed | Not evaluable | Errors |", "|---|---|---|---|---|---|"]
    for n, m in s["metrics"].items():
        L.append(f"| {n} | {_num(m['meanScore'])} | {m['passed']} | {m['failed']} | {m['notEvaluable']} | {m['errors']} |")
    bad = [x for x in r["cases"] if x["verdict"] != "passed"]
    if bad:
        L += ["", "## Failed, errored and inconclusive cases"]
        for x in bad:
            L += ["", f"### {x['verdict'].upper()} — `{x['caseId']}`"] + [f"- {e}" for e in x["failureExplanations"]]
            L.append(f"- Trace: `{r['runId']}.json{x['traceRef']}`")
    L += ["", f"<sub>agencheck {r['environment']['agencheckVersion']} · {r['environment']['platform']}</sub>"]
    return "\n".join(L) + "\n"


def compare_runs(base: Dict[str, Any], cand: Dict[str, Any], tolerance: float = 0.0) -> Dict[str, Any]:
    names = sorted(set(base["summary"]["metrics"]) | set(cand["summary"]["metrics"]))
    delta = lambda x, y: {"before": x, "after": y, "delta": (y - x) if x is not None and y is not None else None}  # noqa: E731
    metrics = [{"metric": n, **delta((base["summary"]["metrics"].get(n) or {}).get("meanScore"), (cand["summary"]["metrics"].get(n) or {}).get("meanScore"))} for n in names]
    before = {c["caseId"]: c["verdict"] for c in base["cases"]}
    regs: List[Dict[str, str]] = []
    imps: List[Dict[str, str]] = []
    for c in cand["cases"]:
        b = before.get(c["caseId"])
        if b == "passed" and c["verdict"] != "passed":
            regs.append({"caseId": c["caseId"], "before": b, "after": c["verdict"]})
        if b and b != "passed" and c["verdict"] == "passed":
            imps.append({"caseId": c["caseId"], "before": b, "after": c["verdict"]})
    pr = delta(base["summary"]["passRate"], cand["summary"]["passRate"])
    regressed = bool(regs) or (pr["delta"] is not None and pr["delta"] < -tolerance) or any(m["delta"] is not None and m["delta"] < -tolerance - 1e-9 for m in metrics)
    return {"baseline": base["runId"], "candidate": cand["runId"], "sameDataset": base["dataset"]["hash"] == cand["dataset"]["hash"],
            "passRate": pr, "metrics": metrics, "regressions": regs, "improvements": imps, "regressed": regressed}


def render_comparison(cmp: Dict[str, Any]) -> str:
    L = ["# Run comparison", "", f"Baseline `{cmp['baseline']}` → candidate `{cmp['candidate']}`", "",
         f"**{'❌ REGRESSION DETECTED' if cmp['regressed'] else '✅ No regression'}**", "",
         "| | Baseline | Candidate | Δ |", "|---|---|---|---|",
         f"| Pass rate | {_pct(cmp['passRate']['before'])} | {_pct(cmp['passRate']['after'])} | {_num(cmp['passRate']['delta'])} |"]
    L += [f"| {m['metric']} | {_num(m['before'])} | {_num(m['after'])} | {_num(m['delta'])} |" for m in cmp["metrics"]]
    if cmp["regressions"]:
        L += ["", "## Regressions"] + [f"- `{x['caseId']}`: {x['before']} → {x['after']}" for x in cmp["regressions"]]
    return "\n".join(L) + "\n"
