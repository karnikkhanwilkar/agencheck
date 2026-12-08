"""Native Python CLI: ``agencheck-py run | validate | list | report | compare | metrics``.

Reads the same agencheck.config.json and writes the same run files as the Node.js CLI.
Exit codes: 0 ok · 1 failures/regression · 2 usage/config error · 3 untrusted run · 130 cancelled.
"""
from __future__ import annotations

import argparse
import json
import sys
import threading
from pathlib import Path
from typing import Any, Dict, List, Optional

from .engine import BUILTIN, compare_runs, create_adapter, evaluate, load_run, render_comparison, render_markdown, save_run
from .engine.runner import ExecutionNotAuthorized, stream_cases
from .protocol import PROTOCOL_VERSION, validate_result

COLOR = sys.stdout.isatty()
_c = lambda code: (lambda s: f"\x1b[{code}m{s}\x1b[0m" if COLOR else s)  # noqa: E731
green, red, yellow, dim, bold = _c(32), _c(31), _c(33), _c(2), _c(1)


def load_config(path: Optional[str]) -> Dict[str, Any]:
    p = Path(path or "agencheck.config.json").resolve()
    if not p.exists():
        if path:
            raise SystemExit(f"Config file not found: {p}")
        return {"agents": {}, "_root": str(Path.cwd())}
    cfg = json.loads(p.read_text(encoding="utf-8"))
    cfg["_root"] = str(p.parent)
    return cfg


def resolve_dataset(cfg: Dict[str, Any], name: str) -> str:
    named = (cfg.get("datasets") or {}).get(name)
    p = Path(cfg["_root"], named or name)
    if not p.exists():
        raise SystemExit(f'Dataset "{name}" is neither a configured dataset nor an existing file.')
    return str(p)


def out_dir(cfg: Dict[str, Any]) -> str:
    return str(Path(cfg["_root"], cfg.get("outputDir", ".agencheck")))


def cmd_run(a: argparse.Namespace, cfg: Dict[str, Any]) -> int:
    agents, datasets = cfg.get("agents") or {}, cfg.get("datasets") or {}
    agent_id = a.agent or (next(iter(agents)) if len(agents) == 1 else None)
    ds = a.dataset or (next(iter(datasets)) if len(datasets) == 1 else None)
    if not agent_id or not ds:
        print(red("run needs --agent and --dataset"), file=sys.stderr)
        return 2
    if agent_id not in agents:
        print(red(f'Unknown agent "{agent_id}"'), file=sys.stderr)
        return 2
    adapter = create_adapter(agent_id, agents[agent_id], cfg["_root"], a.allow_exec)
    r = cfg.get("runner") or {}
    cancel = threading.Event()

    def on_case(c: Dict[str, Any], _n: int) -> None:
        if a.json:
            return
        col = {"passed": green, "failed": red, "error": yellow}.get(c["verdict"], dim)
        print(f"  {col(c['verdict'].ljust(12))} {c['caseId']} {dim(str(c['trials'][0]['latencyMs']) + ' ms')}")
        if c["verdict"] != "passed":
            for f in c["failureExplanations"][:4]:
                print(f"      {dim('↳')} {f}")

    if not a.json:
        print(f"{bold('agencheck-py')} running {bold(agent_id)} on {bold(ds)}…")
    metrics = a.metrics.split(",") if a.metrics else cfg.get("metrics")
    report = evaluate(adapter, resolve_dataset(cfg, ds), agent_id=agent_id, metrics=metrics,
                      judge=(cfg.get("judge") or {}).get("provider") == "mock" and "mock" or None,
                      concurrency=a.concurrency or r.get("concurrency", 1), timeout_ms=a.timeout or r.get("timeoutMs", 30000),
                      retries=a.retries if a.retries is not None else r.get("retries", 0), repetitions=a.repetitions or r.get("repetitions", 1),
                      pass_threshold=r.get("passThreshold", 1.0), tags=a.tags.split(",") if a.tags else None,
                      redact_fields=cfg.get("redactFields"), cancel=cancel, on_case=on_case)
    f = save_run(report, out_dir(cfg))
    s = report["summary"]
    if a.format == "json" or a.json:
        body = json.dumps(report, indent=2, ensure_ascii=False)
    else:
        body = render_markdown(report) if a.format == "markdown" else None
    if a.out and body:
        Path(a.out).parent.mkdir(parents=True, exist_ok=True)
        Path(a.out).write_text(body, encoding="utf-8")
    elif body and (a.json or a.format):
        print(body)
    if not a.json:
        rate = "n/a" if s["passRate"] is None else f"{s['passRate'] * 100:.1f}%"
        print(f"\n{bold(str(s['passed']) + '/' + str(s['total']) + ' passed')} · {red(str(s['failed']) + ' failed')} · "
              f"{yellow(str(s['errored']) + ' errored')} · {dim(str(s['inconclusive']) + ' inconclusive')} · pass rate {rate}")
        print(dim(f"Run {report['runId']} saved to {f}"))
    if report["status"] == "cancelled":
        return 130
    if s["integrityViolation"] or report["status"] == "failed":
        return 3
    return 1 if s["failed"] or s["errored"] or (a.strict and s["inconclusive"]) else 0


def cmd_validate(a: argparse.Namespace, cfg: Dict[str, Any]) -> int:
    ok = True
    for agent_id, acfg in (cfg.get("agents") or {}).items():
        if a.agent and agent_id != a.agent:
            continue
        try:
            adapter = create_adapter(agent_id, acfg, cfg["_root"], a.allow_exec)
        except ExecutionNotAuthorized as exc:
            print(f"{red('✘')} {bold(agent_id)} — {exc}")
            ok = False
            continue
        try:
            info = adapter({"protocolVersion": PROTOCOL_VERSION, "kind": "describe"}, 5.0)
        except Exception:
            info = None
        line = f"{green('✔')} {bold(agent_id)} [{acfg['type']}]" + (f" — {info.get('name')} {info.get('version', '')}" if isinstance(info, dict) and info.get("name") else "")
        if a.probe:
            try:
                res = adapter({"protocolVersion": PROTOCOL_VERSION, "input": "Hello from agencheck validate", "sessionId": "validate"}, 30.0)
                issues = validate_result(res)
                line += f" · probe {res.get('status')}" + (red(" · " + "; ".join(issues)) if issues else "")
                ok &= not issues
            except Exception as exc:
                line, ok = f"{red('✘')} {bold(agent_id)} — probe failed: {exc}", False
        print(line)
    for ds_id, rel in (cfg.get("datasets") or {}).items():
        try:
            n = sum(1 for _ in stream_cases(Path(cfg["_root"], rel)))
            print(f"{green('✔')} dataset {bold(ds_id)} — {n} cases")
        except (ValueError, OSError) as exc:
            print(f"{red('✘')} dataset {bold(ds_id)} — {exc}")
            ok = False
    return 0 if ok else 1


def main(argv: Optional[List[str]] = None) -> None:
    # Windows consoles default to a legacy code page (cp1252); force UTF-8 so → and · don't crash.
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser(prog="agencheck-py", description="Agencheck native Python engine")
    ap.add_argument("--config")
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run")
    for flag in ("--agent", "--dataset", "--metrics", "--tags", "--format", "--out"):
        r.add_argument(flag)
    for flag in ("--concurrency", "--timeout", "--retries", "--repetitions"):
        r.add_argument(flag, type=int)
    r.add_argument("--allow-exec", action="store_true")
    r.add_argument("--strict", action="store_true")
    r.add_argument("--json", action="store_true")
    v = sub.add_parser("validate")
    v.add_argument("agent", nargs="?")
    v.add_argument("--probe", action="store_true")
    v.add_argument("--allow-exec", action="store_true")
    sub.add_parser("list")
    rp = sub.add_parser("report")
    rp.add_argument("run", nargs="?", default="latest")
    rp.add_argument("--format", default="markdown", choices=["markdown", "json"])
    rp.add_argument("--out")
    c = sub.add_parser("compare")
    c.add_argument("baseline", nargs="?", default="previous")
    c.add_argument("candidate", nargs="?", default="latest")
    c.add_argument("--tolerance", type=float, default=0.0)
    c.add_argument("--fail-on-regression", action="store_true")
    c.add_argument("--json", action="store_true")
    sub.add_parser("metrics")
    a = ap.parse_args(argv)
    cfg = load_config(a.config)
    try:
        if a.cmd == "run":
            code = cmd_run(a, cfg)
        elif a.cmd == "validate":
            code = cmd_validate(a, cfg)
        elif a.cmd == "list":
            d = Path(out_dir(cfg), "runs")
            for f in sorted(d.glob("*.json")) if d.exists() else []:
                rep = json.loads(f.read_text(encoding="utf-8"))
                s = rep["summary"]
                print(f"{rep['runId']}  {rep['agent']['id']:<16} {rep['dataset']['id']:<14} {s['passed']}/{s['total']}  {dim(rep['status'])}")
            code = 0
        elif a.cmd == "report":
            rep = load_run(out_dir(cfg), a.run)
            body = render_markdown(rep) if a.format == "markdown" else json.dumps(rep, indent=2, ensure_ascii=False)
            if a.out:
                Path(a.out).write_text(body, encoding="utf-8")
            else:
                print(body)
            code = 0
        elif a.cmd == "compare":
            cmp = compare_runs(load_run(out_dir(cfg), a.baseline), load_run(out_dir(cfg), a.candidate), a.tolerance)
            print(json.dumps(cmp, indent=2) if a.json else render_comparison(cmp))
            code = 1 if cmp["regressed"] and a.fail_on_regression else 0
        else:
            for n, m in BUILTIN.items():
                print(f"{bold(n.ljust(24))} {dim(m.category)}")
            code = 0
    except ExecutionNotAuthorized as exc:
        print(red(f"agencheck-py: {exc}"), file=sys.stderr)
        code = 2
    except (ValueError, FileNotFoundError) as exc:
        print(red(f"agencheck-py: {exc}"), file=sys.stderr)
        code = 2
    sys.exit(code)


if __name__ == "__main__":
    main()
