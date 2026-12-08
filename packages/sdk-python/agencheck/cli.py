"""Thin bridge to the Agencheck engine CLI (Node.js), so Python projects can run `agencheck-py run ...`."""
from __future__ import annotations

import shutil
import subprocess
import sys
from typing import List, Optional


def run(args: List[str], cwd: Optional[str] = None) -> int:
    """Runs ``npx agencheck <args>`` and returns its exit code."""
    npx = shutil.which("npx") or shutil.which("npx.cmd")
    if not npx:
        print("agencheck-py needs Node.js >= 18 (npx) for the evaluation engine.", file=sys.stderr)
        return 2
    return subprocess.call([npx, "--yes", "agencheck", *args], cwd=cwd)


def main() -> None:
    sys.exit(run(sys.argv[1:]))
