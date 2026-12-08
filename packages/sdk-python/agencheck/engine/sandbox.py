"""Docker sandbox for subprocess agents (PRD §10: sandboxed execution, network and filesystem restrictions)."""
from __future__ import annotations

from pathlib import Path
from typing import Any, Dict, List


def docker_command(cfg: Dict[str, Any], root: str) -> List[str]:
    """Wraps an agent command in `docker run` with no network, a read-only mount and resource limits.

    sandbox: {"type": "docker", "image": "python:3.11-slim", "network": false, "memory": "512m",
              "cpus": "1", "mount": ".", "readOnly": true, "env": {...}}
    """
    sb = cfg.get("sandbox") or {}
    image = sb.get("image")
    if not image:
        raise ValueError('sandbox.image is required for {"type": "docker"}')
    mount = str(Path(root, sb.get("mount", cfg.get("cwd", "."))).resolve())
    args = ["docker", "run", "--rm", "-i", "--init",
            "--network", "bridge" if sb.get("network") else "none",
            "--memory", str(sb.get("memory", "512m")), "--cpus", str(sb.get("cpus", "1")),
            "--pids-limit", str(sb.get("pidsLimit", 256)), "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
            "-v", f"{mount}:/agent{':ro' if sb.get('readOnly', True) else ''}", "-w", "/agent",
            "-e", "AGENCHECK=1", "-e", "PYTHONUNBUFFERED=1", "-e", "PYTHONIOENCODING=utf-8"]
    if sb.get("readOnly", True):
        args += ["--read-only", "--tmpfs", "/tmp:rw,size=64m"]
    for k, v in (sb.get("env") or {}).items():
        args += ["-e", f"{k}={v}"]
    return args + [image] + list(cfg["command"])


import atexit
import secrets
import subprocess
import threading

_LIVE: set = set()


@atexit.register
def _cleanup() -> None:
    for name in list(_LIVE):
        subprocess.run(["docker", "rm", "-f", name], capture_output=True)


def docker_run_args(cfg: Dict[str, Any], root: str) -> List[str]:
    """Isolation flags without `docker run --rm -i` / image / command (shared by fresh and warm modes)."""
    full = docker_command(cfg, root)
    image_idx = full.index(cfg["sandbox"]["image"])
    return full[4:image_idx]  # strip "docker run --rm -i"


class WarmContainer:
    """One container per run; requests via `docker exec`. Start-up is measured as setup, not latency.
    On timeout the container is killed (hard stop) and restarted for the next request."""

    def __init__(self, cfg: Dict[str, Any], root: str):
        self.args = docker_run_args(cfg, root)
        self.image = cfg["sandbox"]["image"]
        self.command = list(cfg["command"])
        self.name = None
        self.lock = threading.Lock()
        self.setup_ms = None

    def start(self) -> str:
        with self.lock:
            if self.name:
                return self.name
            import time
            t0 = time.perf_counter()
            name = f"agencheck-{secrets.token_hex(4)}"
            r = subprocess.run(["docker", "run", "-d", "--name", name, *self.args, "--entrypoint", "tail", self.image, "-f", "/dev/null"],
                               capture_output=True, text=True)
            if r.returncode != 0:
                raise RuntimeError(f"docker run failed: {r.stderr.strip()}")
            self.name = name
            _LIVE.add(name)
            if self.setup_ms is None:
                self.setup_ms = round((time.perf_counter() - t0) * 1000)
            return name

    def kill(self) -> None:
        with self.lock:
            if self.name:
                subprocess.run(["docker", "rm", "-f", self.name], capture_output=True)
                _LIVE.discard(self.name)
                self.name = None

    def exec_command(self) -> List[str]:
        return ["docker", "exec", "-i", self.start(), *self.command]
