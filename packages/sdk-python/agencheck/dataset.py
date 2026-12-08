"""Python dataset definitions: build, validate and export cases as JSON/JSONL."""
from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Union

Case = Dict[str, Any]


def case(id: str, input: Any, *, expected: Optional[Dict[str, Any]] = None, context: Optional[Dict[str, Any]] = None,
         tags: Optional[List[str]] = None, metrics: Optional[List[str]] = None) -> Case:
    c: Case = {"id": id, "input": input}
    if context:
        c["context"] = context
    if expected:
        c["expected"] = expected
    if tags:
        c["tags"] = tags
    if metrics:
        c["metrics"] = metrics
    return c


def validate_case(c: Any, where: str = "case") -> List[str]:
    issues: List[str] = []
    if not isinstance(c, dict):
        return [f"{where}: must be an object"]
    if not isinstance(c.get("id"), str) or not c.get("id"):
        issues.append(f'{where}: "id" must be a non-empty string')
    if "input" not in c:
        issues.append(f'{where}: "input" is required')
    exp = c.get("expected")
    if exp is not None:
        if not isinstance(exp, dict):
            issues.append(f'{where}: "expected" must be an object')
        else:
            for k in ("required_tools", "forbidden_tools", "tool_order"):
                if k in exp and (not isinstance(exp[k], list) or not all(isinstance(t, str) for t in exp[k])):
                    issues.append(f"{where}: expected.{k} must be a list of strings")
            if "output_matches" in exp:
                try:
                    re.compile(exp["output_matches"])
                except re.error:
                    issues.append(f"{where}: expected.output_matches is not a valid regex")
    return issues


def validate(cases: Iterable[Case]) -> List[str]:
    issues: List[str] = []
    seen = set()
    for i, c in enumerate(cases):
        issues += validate_case(c, f"cases[{i}]")
        if isinstance(c, dict):
            if c.get("id") in seen:
                issues.append(f'cases[{i}]: duplicate id "{c.get("id")}"')
            seen.add(c.get("id"))
    return issues


def write(path: Union[str, Path], cases: List[Case]) -> Path:
    problems = validate(cases)
    if problems:
        raise ValueError("Invalid dataset:\n  - " + "\n  - ".join(problems))
    p = Path(path)
    if p.suffix in (".jsonl", ".ndjson"):
        p.write_text("".join(json.dumps(c) + "\n" for c in cases), encoding="utf-8")
    else:
        p.write_text(json.dumps(cases, indent=2) + "\n", encoding="utf-8")
    return p


def load(path: Union[str, Path]) -> List[Case]:
    p = Path(path)
    text = p.read_text(encoding="utf-8")
    if p.suffix in (".jsonl", ".ndjson"):
        cases = [json.loads(line) for line in text.splitlines() if line.strip() and not line.strip().startswith("//")]
    else:
        data = json.loads(text)
        cases = data if isinstance(data, list) else data.get("cases", [])
    problems = validate(cases)
    if problems:
        raise ValueError("Invalid dataset:\n  - " + "\n  - ".join(problems))
    return cases
