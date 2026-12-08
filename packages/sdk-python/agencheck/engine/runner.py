"""Native Python evaluation engine. Produces the same RunReport JSON (schema 1.0) as the TypeScript engine."""
from __future__ import annotations

import concurrent.futures as cf
import copy
import datetime as dt
import hashlib
import importlib.util
import json
import os
import platform
import secrets
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, Iterator, List, Optional, Union

from ..protocol import PROTOCOL_VERSION, validate_result
from ..runtime import handle_request
from .metrics import BUILTIN, EvaluationContext, Metric, auto_metric_names, mock_judge, stable_stringify
from .normalize import normalize_trace, sanitize

VERSION = "0.2.0"
Adapter = Callable[[Dict[str, Any], float], Dict[str, Any]]


class ExecutionNotAuthorized(Exception):
    def __init__(self, agent_id: str):
        super().__init__(f'Agent "{agent_id}" runs local code. Agencheck never executes an agent process without explicit authorization: '
                         'set "trusted": true on the agent in agencheck.config.json, or pass --allow-exec.')


# ---------------- adapters ----------------

SAFE_ENV = ["PATH", "Path", "PATHEXT", "SYSTEMROOT", "SystemRoot", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR", "HOME",
            "USERPROFILE", "LANG", "LC_ALL", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA"]


def sandbox_env(extra: Optional[Dict[str, str]] = None, pass_env: Optional[List[str]] = None) -> Dict[str, str]:
    env = {k: os.environ[k] for k in SAFE_ENV + list(pass_env or []) if k in os.environ}
    env.update({"PYTHONIOENCODING": "utf-8", "PYTHONUNBUFFERED": "1", "AGENCHECK": "1"})
    env.update(extra or {})
    return env


def _last_json(stdout: str) -> Any:
    t = stdout.strip()
    if not t:
        return None
    try:
        return json.loads(t)
    except ValueError:
        for line in reversed([l for l in t.splitlines() if l.strip()]):
            try:
                return json.loads(line)
            except ValueError:
                continue
    return None


def coerce_result(raw: Any) -> Dict[str, Any]:
    if isinstance(raw, dict) and raw.get("status") in ("success", "error"):
        issues = validate_result(raw)
        return raw if not issues else {"status": "error", "error": {"code": "protocol_violation", "message": "; ".join(issues), "details": raw}}
    return {"status": "success", "output": raw}


def callable_adapter(fn: Callable[..., Any], info: Optional[Dict[str, Any]] = None) -> Adapter:
    def run(req: Dict[str, Any], timeout: float) -> Dict[str, Any]:
        if req.get("kind") == "describe":
            return handle_request(fn, req, info or getattr(fn, "__agencheck_info__", None))
        return handle_request(fn, req)
    run.__agencheck_adapter__ = True  # type: ignore[attr-defined]
    return run


def subprocess_adapter(command: List[str], cwd: Optional[str] = None, env: Optional[Dict[str, str]] = None,
                       pass_env: Optional[List[str]] = None, max_output: int = 10 * 1024 * 1024) -> Adapter:
    def run(req: Dict[str, Any], timeout: float) -> Dict[str, Any]:
        try:
            p = subprocess.run(command, input=json.dumps(req) + "\n", capture_output=True, text=True, encoding="utf-8",
                               cwd=cwd, env=sandbox_env(env, pass_env), timeout=timeout)
        except subprocess.TimeoutExpired:
            raise TimeoutError(f"Agent did not respond within {int(timeout * 1000)} ms")
        except OSError as exc:
            return {"status": "error", "error": {"code": "spawn_failed", "message": f"Could not start {command[0]}: {exc}"}}
        if len(p.stdout) > max_output:
            return {"status": "error", "error": {"code": "output_limit", "message": "Agent exceeded the stdout size limit."}}
        data = _last_json(p.stdout)
        if data is None:
            return {"status": "error", "error": {"code": "invalid_response", "message": f"Process exited with code {p.returncode} without a JSON result. stderr: {p.stderr[-500:]}"}}
        return data if req.get("kind") == "describe" else coerce_result(data)
    run.__agencheck_adapter__ = True  # type: ignore[attr-defined]
    return run


def http_adapter(url: str, headers: Optional[Dict[str, str]] = None) -> Adapter:
    hdrs = {"content-type": "application/json"}
    for k, v in (headers or {}).items():
        hdrs[k] = os.path.expandvars(v)

    def run(req: Dict[str, Any], timeout: float) -> Dict[str, Any]:
        r = urllib.request.Request(url, data=json.dumps(req).encode(), headers=hdrs, method="POST")
        try:
            with urllib.request.urlopen(r, timeout=timeout) as resp:
                body, code = resp.read().decode("utf-8", "replace"), resp.status
        except urllib.error.HTTPError as exc:
            body, code = exc.read().decode("utf-8", "replace"), exc.code
        except (TimeoutError, OSError) as exc:
            if "timed out" in str(exc):
                raise TimeoutError(f"Agent did not respond within {int(timeout * 1000)} ms")
            raise ConnectionError(str(exc))
        try:
            data = json.loads(body)
        except ValueError:
            return {"status": "error", "error": {"code": "invalid_response" if code < 400 else f"http_{code}", "message": f"Agent returned non-JSON (HTTP {code}): {body[:300]}"}}
        return data if req.get("kind") == "describe" else coerce_result(data)
    run.__agencheck_adapter__ = True  # type: ignore[attr-defined]
    return run


def warm_docker_adapter(container: Any) -> Adapter:
    def run(req: Dict[str, Any], timeout: float) -> Dict[str, Any]:
        try:
            cmd = container.exec_command()
        except RuntimeError as exc:
            return {"status": "error", "error": {"code": "sandbox_failed", "message": str(exc)}}
        try:
            return subprocess_adapter(cmd)(req, timeout)
        except TimeoutError:
            container.kill()  # `docker exec` can't stop the process inside the container
            raise
    run.__agencheck_adapter__ = True  # type: ignore[attr-defined]
    run.setup = lambda: (container.start(), container.setup_ms)[1]  # type: ignore[attr-defined]
    run.close = container.kill  # type: ignore[attr-defined]
    return run


def _process_entry(fn: Callable[..., Any], req: Dict[str, Any], q: Any) -> None:
    try:
        q.put(handle_request(fn, req))
    except Exception as exc:  # pragma: no cover - handle_request already catches agent errors
        q.put({"status": "error", "error": {"code": "agent_exception", "message": str(exc)}})


def process_adapter(fn: Callable[..., Any]) -> Adapter:
    """Runs a module-level function in a child process per request; terminated on timeout (hard stop).
    The function must be importable (defined at module top level), not a lambda or closure."""
    import multiprocessing as mp
    ctx = mp.get_context("spawn")

    def run(req: Dict[str, Any], timeout: float) -> Dict[str, Any]:
        if req.get("kind") == "describe":
            return handle_request(fn, req, getattr(fn, "__agencheck_info__", None))
        q = ctx.Queue()
        p = ctx.Process(target=_process_entry, args=(fn, req, q), daemon=True)
        p.start()
        try:
            return q.get(timeout=timeout)
        except Exception:
            raise TimeoutError(f"Agent did not respond within {int(timeout * 1000)} ms")
        finally:
            if p.is_alive():
                p.terminate()
            p.join(1)
    run.__agencheck_adapter__ = True  # type: ignore[attr-defined]
    return run


def load_python_callable(spec: str, root: str = ".") -> Callable[..., Any]:
    """'path/to/file.py:function' → the function."""
    path, _, attr = spec.rpartition(":") if ":" in spec.replace(":\\", "") else (spec, "", "agent")
    if not path:
        path, attr = spec, "agent"
    full = Path(root, path).resolve()
    mod_spec = importlib.util.spec_from_file_location(f"agencheck_user_{full.stem}", full)
    if mod_spec is None or mod_spec.loader is None:
        raise ImportError(f"Cannot load {full}")
    module = importlib.util.module_from_spec(mod_spec)
    sys.path.insert(0, str(full.parent))
    mod_spec.loader.exec_module(module)
    return getattr(module, attr or "agent")


def create_adapter(agent_id: str, cfg: Dict[str, Any], root: str, allow_exec: bool = False) -> Adapter:
    t = cfg.get("type")
    if t in ("subprocess", "module", "python") and not cfg.get("trusted") and not allow_exec:
        raise ExecutionNotAuthorized(agent_id)
    if t == "http":
        return http_adapter(cfg["url"], cfg.get("headers"))
    if t == "subprocess":
        if cfg.get("sandbox", {}).get("type") == "docker":
            from .sandbox import WarmContainer, docker_command
            if cfg["sandbox"].get("mode") == "fresh":
                return subprocess_adapter(docker_command(cfg, root), cwd=root, env=None, pass_env=None)
            return warm_docker_adapter(WarmContainer(cfg, root))
        return subprocess_adapter(cfg["command"], cwd=str(Path(root, cfg.get("cwd", "."))), env=cfg.get("env"), pass_env=cfg.get("passEnv"))
    if t == "python":
        if cfg.get("isolation") == "inline":
            return callable_adapter(load_python_callable(cfg["path"], root))
        # Default: a separate process, so a hung agent is killed on timeout (threads can't be).
        return subprocess_adapter([cfg.get("python", sys.executable), "-m", "agencheck.serve", cfg["path"]], cwd=root,
                                  env=cfg.get("env"), pass_env=["PYTHONPATH", *(cfg.get("passEnv") or [])])
    if t == "module":
        return subprocess_adapter(["node", "-e", _NODE_MODULE_SHIM, str(Path(root, cfg["path"]).resolve()), cfg.get("export", "default")], cwd=root)
    raise ValueError(f'Unknown agent type "{t}"')


# Lets the Python engine run JS module agents by delegating one request to Node.
_NODE_MODULE_SHIM = r"""
const [file, exp] = process.argv.slice(1);
let raw = ""; process.stdin.on("data", d => raw += d).on("end", async () => {
  const req = JSON.parse(raw || "{}"); const mod = await import(require("url").pathToFileURL(file).href);
  const fn = mod[exp]; const events = []; const id = () => Math.random().toString(36).slice(2);
  const trace = { tool: async (name, args, f) => { const c = id(); events.push({ id: id(), type: "tool_called", timestamp: new Date().toISOString(), data: { tool: name, callId: c, arguments: args } });
      try { const r = await f(); events.push({ id: id(), type: "tool_completed", timestamp: new Date().toISOString(), data: { tool: name, callId: c, result: r } }); return r; }
      catch (e) { events.push({ id: id(), type: "tool_failed", timestamp: new Date().toISOString(), data: { tool: name, callId: c, error: String(e.message || e) } }); throw e; } },
    llm: (model, usage) => events.push({ id: id(), type: "llm_response", timestamp: new Date().toISOString(), data: { model, usage } }),
    event: (type, data) => events.push({ id: id(), type, timestamp: new Date().toISOString(), data }) };
  if (req.kind === "describe") return console.log(JSON.stringify(mod.agentInfo || { name: "js-module" }));
  try { let out = await fn(req.input, { ...req, trace });
    if (!(out && (out.status === "success" || out.status === "error"))) out = { status: "success", output: out };
    if (!out.trace && events.length) out.trace = { events }; console.log(JSON.stringify(out)); }
  catch (e) { console.log(JSON.stringify({ status: "error", error: { code: e.code || "agent_exception", message: String(e.message || e) }, trace: events.length ? { events } : undefined })); }
});
"""


# ---------------- datasets ----------------

def stream_cases(path: Union[str, Path]) -> Iterator[Dict[str, Any]]:
    from ..dataset import validate_case
    p = Path(path)
    seen = set()

    def check(c: Any, where: str) -> Dict[str, Any]:
        issues = validate_case(c, where)
        if not issues and c["id"] in seen:
            issues = [f'{where}: duplicate id "{c["id"]}"']
        if issues:
            raise ValueError(f"Invalid dataset {p}:\n  - " + "\n  - ".join(issues))
        seen.add(c["id"])
        return c

    if p.suffix in (".jsonl", ".ndjson"):
        with p.open(encoding="utf-8") as fh:
            for n, line in enumerate(fh, 1):
                s = line.strip()
                if not s or s.startswith("//"):
                    continue
                try:
                    obj = json.loads(s)
                except ValueError as exc:
                    raise ValueError(f"Invalid JSON on line {n} of {p}: {exc}")
                yield check(obj, f"line {n}")
    else:
        data = json.loads(p.read_text(encoding="utf-8"))
        cases = data if isinstance(data, list) else data.get("cases")
        if not isinstance(cases, list):
            raise ValueError(f'{p}: expected an array of cases or {{"cases": [...]}}')
        for i, c in enumerate(cases):
            yield check(c, f"cases[{i}]")


def file_sha256(path: Union[str, Path]) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


# ---------------- runner ----------------

def new_run_id(now: Optional[dt.datetime] = None) -> str:
    d = now or dt.datetime.now(dt.timezone.utc)
    return f"run-{d:%Y%m%d}-{d:%H%M%S}{d.microsecond // 1000:03d}-{secrets.token_hex(3)}"


def _iso(d: dt.datetime) -> str:
    return d.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _trial_verdict(case: Dict[str, Any], result: Dict[str, Any], metrics: Dict[str, Any]) -> str:
    rs = list(metrics.values())
    if any(m["status"] == "error" for m in rs):
        return "error"
    if result.get("status") == "error" and (case.get("expected") or {}).get("status") != "error":
        return "error"
    if any(m["status"] == "failed" for m in rs):
        return "failed"
    if not any(m["status"] == "passed" for m in rs):
        return "inconclusive"
    return "passed"


def evaluate(agent: Union[Adapter, Callable[..., Any]], dataset: Union[str, Path, List[Dict[str, Any]]], *, agent_id: str = "agent",
             metrics: Optional[List[Union[str, Dict[str, Any], Metric]]] = None, custom_metrics: Optional[List[Metric]] = None,
             judge: Any = None, concurrency: int = 1, timeout_ms: int = 30000, retries: int = 0, repetitions: int = 1,
             pass_threshold: float = 1.0, tags: Optional[List[str]] = None, redact_fields: Optional[List[str]] = None,
             cancel: Optional[threading.Event] = None, on_case: Optional[Callable[[Dict[str, Any], int], None]] = None,
             output_dir: Optional[str] = None, agent_info: Optional[Dict[str, Any]] = None, isolate: bool = False) -> Dict[str, Any]:
    """Runs every case against the agent and returns a RunReport dict (identical schema to the TS engine).

    isolate=True runs a plain function agent in a child process so a hung agent is killed on timeout.
    """
    if getattr(agent, "__agencheck_adapter__", False):
        adapter: Adapter = agent  # type: ignore[assignment]
    else:
        adapter = process_adapter(agent) if isolate else callable_adapter(agent)
    registry = dict(BUILTIN)
    for m in custom_metrics or []:
        registry[m.name] = m
    resolved = _resolve(metrics, registry) if metrics else None
    judge_fn = mock_judge if judge in ("mock", {"provider": "mock"}) else judge
    timeout = timeout_ms / 1000
    started = dt.datetime.now(dt.timezone.utc)
    run_id = new_run_id(started)
    setup_ms = None
    if hasattr(adapter, "setup"):
        try:
            setup_ms = adapter.setup()  # type: ignore[attr-defined]
        except Exception:
            setup_ms = None  # failures surface as per-case errors
    info = agent_info
    if info is None:
        try:
            got = adapter({"protocolVersion": PROTOCOL_VERSION, "kind": "describe"}, 5.0)
            info = got if isinstance(got, dict) and isinstance(got.get("name"), str) else None
        except Exception:  # describe is optional
            info = None

    inline = isinstance(dataset, list)
    ds_path = None if inline else str(Path(dataset))
    ds_hash = hashlib.sha256(stable_stringify(dataset).encode()).hexdigest() if inline else file_sha256(ds_path)  # type: ignore[arg-type]
    cases_iter: Iterable[Dict[str, Any]] = dataset if inline else stream_cases(ds_path)  # type: ignore[assignment]
    cancel = cancel or threading.Event()
    lock = threading.Lock()
    results: Dict[int, Dict[str, Any]] = {}
    done = [0]
    fatal: List[str] = []

    def run_case(index: int, case: Dict[str, Any]) -> None:
        if cancel.is_set():
            return  # cancelled before this case started
        trials = []
        for t in range(max(1, repetitions)):
            request = copy.deepcopy({"protocolVersion": PROTOCOL_VERSION, "input": case.get("input"), "context": case.get("context"),
                                     "sessionId": f"{case['id']}#{t + 1}", "metadata": {"caseId": case["id"], "trial": t + 1, "tags": case.get("tags") or []}})
            if request["context"] is None:
                del request["context"]
            attempts, result, latency = 0, None, 0
            while True:
                attempts += 1
                t0 = time.perf_counter()
                # Enforce the timeout even for in-process callables. A hung thread can't be killed in Python,
                # so it is abandoned (shutdown(wait=False)); use subprocess/sandboxed agents for untrusted code.
                ex = cf.ThreadPoolExecutor(1)
                try:
                    result = ex.submit(adapter, request, timeout).result(timeout=timeout)
                    latency = round((time.perf_counter() - t0) * 1000)
                    break
                except (TimeoutError, cf.TimeoutError) as exc:
                    latency = round((time.perf_counter() - t0) * 1000)
                    result = {"status": "error", "error": {"code": "timeout", "message": str(exc) or f"Agent did not respond within {timeout_ms} ms"}}
                except Exception as exc:  # transport failure
                    latency = round((time.perf_counter() - t0) * 1000)
                    result = {"status": "error", "error": {"code": "transport_error", "message": str(exc)}}
                finally:
                    ex.shutdown(wait=False)
                if attempts > retries or cancel.is_set():
                    break
            trace = normalize_trace(result)
            specs = resolved or _resolve(case.get("metrics") or auto_metric_names(case), registry)
            mres: Dict[str, Any] = {}
            for metric, options in specs:
                ctx = EvaluationContext(case, request, result, trace, latency, agent_id, options, judge_fn)
                try:
                    mres[metric.name] = metric.evaluate(ctx)
                except Exception as exc:
                    mres[metric.name] = {"status": "error", "explanation": f"Metric threw: {exc}"}
            trials.append({"trial": t + 1, "attempts": attempts, "verdict": _trial_verdict(case, result, mres), "latencyMs": latency,
                           "request": sanitize(request, redact_fields), "result": sanitize(result, redact_fields),
                           "trace": sanitize(trace.to_dict(), redact_fields), "metrics": mres})
        passed = sum(1 for t in trials if t["verdict"] == "passed")
        rate = passed / len(trials)
        if rate >= pass_threshold:
            verdict = "passed"
        elif all(t["verdict"] == "error" for t in trials):
            verdict = "error"
        elif all(t["verdict"] == "inconclusive" for t in trials):
            verdict = "inconclusive"
        elif any(t["verdict"] in ("failed", "error") for t in trials):
            verdict = "failed"
        else:
            verdict = "inconclusive"
        expl: List[str] = []
        for t in trials:
            if t["result"].get("status") == "error":
                e = t["result"].get("error") or {}
                expl.append(f"trial {t['trial']}: agent error {e.get('code')}: {e.get('message')}")
            for n, m in t["metrics"].items():
                if m["status"] in ("failed", "error"):
                    expl.append(f"trial {t['trial']}: {n} {m['status']} — {m.get('explanation', '')}")
        cr = {"caseId": case["id"], "tags": case.get("tags") or [], "verdict": verdict, "passRate": rate, "trials": trials,
              "failureExplanations": list(dict.fromkeys(expl)), "traceRef": ""}
        with lock:
            results[index] = cr
            done[0] += 1
        if on_case:
            on_case(cr, done[0])

    try:
        with cf.ThreadPoolExecutor(max(1, concurrency)) as pool:
            futures = []
            idx = 0
            try:
                for case in cases_iter:
                    if cancel.is_set():
                        break
                    if tags and not set(case.get("tags") or []) & set(tags):
                        continue
                    futures.append(pool.submit(run_case, idx, case))
                    idx += 1
            except ValueError as exc:
                fatal.append(str(exc))
            for f in futures:
                f.result()
    except KeyboardInterrupt:
        cancel.set()

    integrity = False
    if ds_path:
        try:
            integrity = file_sha256(ds_path) != ds_hash
        except OSError:
            integrity = True
    cases = [results[i] for i in sorted(results)]
    for i, c in enumerate(cases):
        c["traceRef"] = f"#/cases/{i}/trials"
    finished = dt.datetime.now(dt.timezone.utc)
    config = {"metrics": [m.name for m, _ in resolved] if resolved else "auto", "concurrency": max(1, concurrency), "timeoutMs": timeout_ms,
              "retries": retries, "repetitions": max(1, repetitions), "passThreshold": pass_threshold}
    if judge_fn is not None:
        config["judge"] = {"provider": "mock" if judge_fn is mock_judge else getattr(judge_fn, "__name__", "custom")}
    if tags:
        config["tags"] = tags
    report = {
        "schemaVersion": "1.0", "runId": run_id,
        "status": "failed" if fatal else "cancelled" if cancel.is_set() else "completed",
        "startedAt": _iso(started), "finishedAt": _iso(finished), "durationMs": int((finished - started).total_seconds() * 1000),
        "agent": {k: v for k, v in {"id": agent_id, "name": (info or {}).get("name"), "version": (info or {}).get("version"),
                                     "framework": (info or {}).get("framework"), "protocolVersion": (info or {}).get("protocolVersion"),
                                     "capabilities": (info or {}).get("capabilities")}.items() if v is not None},
        "dataset": {k: v for k, v in {"id": "inline" if inline else Path(ds_path).name.rsplit(".", 1)[0], "path": ds_path, "hash": ds_hash,
                                       "format": "inline" if inline else ("jsonl" if ds_path.endswith((".jsonl", ".ndjson")) else "json"),  # type: ignore[union-attr]
                                       "caseCount": len(cases)}.items() if v is not None},
        "config": config,
        "configHash": hashlib.sha256(stable_stringify({"config": config}).encode()).hexdigest(),
        "environment": {"agencheckVersion": f"py-{VERSION}", "node": "n/a", "platform": f"{sys.platform}-{platform.machine().lower()}", "python": platform.python_version()},
        "summary": summarize(cases, integrity),
        "cases": cases,
    }
    if setup_ms is not None:
        report["setupMs"] = setup_ms
    if fatal:
        report["error"] = fatal[0]
    if hasattr(adapter, "close"):
        try:
            adapter.close()  # type: ignore[attr-defined]
        except Exception:
            pass
    if output_dir:
        save_run(report, output_dir)
    return report


def _resolve(specs: List[Any], registry: Dict[str, Metric]) -> List[Any]:
    out = []
    for s in specs:
        if isinstance(s, Metric):
            out.append((s, {}))
            continue
        name, opts = (s, {}) if isinstance(s, str) else (s["name"], s.get("options") or {})
        if name not in registry:
            raise ValueError(f'Unknown metric "{name}". Available: {", ".join(registry)}')
        out.append((registry[name], opts))
    return out


def summarize(cases: List[Dict[str, Any]], integrity: bool = False) -> Dict[str, Any]:
    count = lambda v: sum(1 for c in cases if c["verdict"] == v)  # noqa: E731
    p, f, i, e = count("passed"), count("failed"), count("inconclusive"), count("error")
    metrics: Dict[str, Dict[str, Any]] = {}
    scores: Dict[str, List[float]] = {}
    tools: Dict[str, int] = {}
    lat: List[int] = []
    failures: Dict[str, Dict[str, Any]] = {}
    tin = tout = 0
    have_tok = have_cost = False
    total_cost = 0.0
    for c in cases:
        for t in c["trials"]:
            lat.append(t["latencyMs"])
            for tc in t["trace"]["toolCalls"]:
                tools[tc["name"]] = tools.get(tc["name"], 0) + 1
            u = t["trace"].get("usage")
            if u and (u.get("inputTokens") is not None or u.get("outputTokens") is not None):
                have_tok = True
                tin += u.get("inputTokens") or 0
                tout += u.get("outputTokens") or 0
            if u and u.get("costUsd") is not None:
                have_cost, total_cost = True, total_cost + u["costUsd"]
            for n, m in t["metrics"].items():
                s = metrics.setdefault(n, {"meanScore": None, "passed": 0, "failed": 0, "notEvaluable": 0, "errors": 0})
                key = {"passed": "passed", "failed": "failed", "not_evaluable": "notEvaluable"}.get(m["status"], "errors")
                s[key] += 1
                if isinstance(m.get("score"), (int, float)) and m["status"] in ("passed", "failed"):
                    scores.setdefault(n, []).append(m["score"])
                if m["status"] in ("failed", "error"):
                    fp = failures.setdefault(n, {"count": 0, "example": f"{c['caseId']}: {m.get('explanation', '')}"})
                    fp["count"] += 1
    for n, arr in scores.items():
        metrics[n]["meanScore"] = sum(arr) / len(arr)
    lat.sort()
    pct = lambda q: lat[min(len(lat) - 1, max(0, -(-q * len(lat) // 100) - 1))]  # noqa: E731
    decidable = p + f + e
    return {
        "total": len(cases), "passed": p, "failed": f, "inconclusive": i, "errored": e,
        "passRate": p / decidable if decidable else None, "metrics": metrics,
        "latencyMs": {"mean": round(sum(lat) / len(lat)), "p50": pct(50), "p95": pct(95), "max": lat[-1]} if lat else None,
        "tokens": {"inputTokens": tin, "outputTokens": tout, "totalTokens": tin + tout} if have_tok else None,
        "costUsd": total_cost if have_cost else None, "judgeCostUsd": None, "toolUsage": tools,
        "failurePatterns": sorted([{"metric": n, **v} for n, v in failures.items()], key=lambda x: -x["count"]),
        "integrityViolation": integrity,
    }


def save_run(report: Dict[str, Any], output_dir: str) -> Path:
    d = Path(output_dir, "runs")
    d.mkdir(parents=True, exist_ok=True)
    f = d / f"{report['runId']}.json"
    tmp = f.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, f)
    return f


def load_run(output_dir: str, ref: str = "latest") -> Dict[str, Any]:
    d = Path(output_dir, "runs")
    if ref in ("latest", "previous"):
        runs = sorted(d.glob("*.json")) if d.exists() else []
        k = 1 if ref == "latest" else 2
        if len(runs) < k:
            raise FileNotFoundError(f"No {ref} run in {d}")
        return json.loads(runs[-k].read_text(encoding="utf-8"))
    f = Path(ref) if ref.endswith(".json") else d / f"{ref}.json"
    return json.loads(f.read_text(encoding="utf-8"))
