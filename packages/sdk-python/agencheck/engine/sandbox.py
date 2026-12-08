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
