"""Native Python evaluation engine (schema-compatible with the TypeScript engine)."""
from .metrics import BUILTIN, EvaluationContext, Metric, auto_metric_names, mock_judge
from .normalize import NormalizedTrace, from_messages, normalize_trace, sanitize
from .report import compare_runs, render_comparison, render_markdown
from .runner import (VERSION, ExecutionNotAuthorized, callable_adapter, process_adapter, create_adapter, evaluate, http_adapter, load_run,
                     new_run_id, save_run, stream_cases, subprocess_adapter, summarize)

__all__ = ["BUILTIN", "EvaluationContext", "Metric", "auto_metric_names", "mock_judge", "NormalizedTrace", "from_messages",
           "normalize_trace", "sanitize", "compare_runs", "render_comparison", "render_markdown", "VERSION", "ExecutionNotAuthorized",
           "callable_adapter", "process_adapter", "create_adapter", "evaluate", "http_adapter", "load_run", "new_run_id", "save_run", "stream_cases",
           "subprocess_adapter", "summarize"]
