"""Run a plain Python callable as a protocol agent: ``python -m agencheck.serve path/to/agent.py:function``.

Used by the TypeScript engine for ``{"type": "python"}`` agents. ``--http PORT`` serves it over HTTP instead.
"""
from __future__ import annotations

import sys

from .engine.runner import load_python_callable
from .runtime import run_stdio, serve_http


def main(argv=None) -> None:
    args = list(sys.argv[1:] if argv is None else argv)
    if not args:
        sys.exit("usage: python -m agencheck.serve file.py[:function] [--http PORT]")
    fn = load_python_callable(args[0])
    info = getattr(fn, "__agencheck_info__", None)
    if "--http" in args:
        port = int(args[args.index("--http") + 1])
        print(f"agencheck agent on http://127.0.0.1:{port}/", file=sys.stderr, flush=True)
        serve_http(fn, port=port, info=info).serve_forever()
    else:
        run_stdio(fn, info)


if __name__ == "__main__":
    main()
