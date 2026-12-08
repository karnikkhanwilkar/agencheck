"""Trace normalization — mirrors packages/agencheck/src/core/traces/normalize.ts."""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

_counter = [0]


def _nid() -> str:
    _counter[0] += 1
    return f"evt_{_counter[0]:x}"


def _maybe_json(v: Any) -> Any:
    if isinstance(v, str):
        try:
            return json.loads(v)
        except ValueError:
            return v
    return v


@dataclass
class ToolCall:
    index: int
    callId: str
    name: str
    arguments: Any
    status: str = "pending"  # completed | failed | pending
    result: Any = None
    error: Any = None

    def to_dict(self) -> Dict[str, Any]:
        d = {"index": self.index, "callId": self.callId, "name": self.name, "arguments": self.arguments, "status": self.status}
        if self.status == "completed":
            d["result"] = self.result
        if self.status == "failed":
            d["error"] = self.error
        return d


@dataclass
class NormalizedTrace:
    available: bool = False
    source: str = "none"
    events: List[Dict[str, Any]] = field(default_factory=list)
    toolCalls: List[ToolCall] = field(default_factory=list)
    handoffs: List[Dict[str, Any]] = field(default_factory=list)
    usage: Optional[Dict[str, Any]] = None

    def to_dict(self) -> Dict[str, Any]:
        d: Dict[str, Any] = {"available": self.available, "source": self.source, "events": self.events,
                             "toolCalls": [t.to_dict() for t in self.toolCalls], "handoffs": self.handoffs}
        if self.usage is not None:
            d["usage"] = self.usage
        return d


def _block_text(content: Any) -> Any:
    if isinstance(content, list):
        texts = [b.get("text", b) if isinstance(b, dict) else b for b in content]
        return texts[0] if len(texts) == 1 else texts
    return content


def from_messages(messages: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    events: List[Dict[str, Any]] = []
    names: Dict[str, str] = {}
    for m in messages:
        u = m.get("usage")
        if m.get("role") == "assistant" and isinstance(u, dict):
            events.append({"id": _nid(), "type": "llm_response", "data": {"usage": {
                "inputTokens": u.get("inputTokens", u.get("input_tokens", u.get("prompt_tokens"))),
                "outputTokens": u.get("outputTokens", u.get("output_tokens", u.get("completion_tokens"))),
                "costUsd": u.get("costUsd")}}})
        for tc in m.get("tool_calls") or []:
            fn = tc.get("function") or {}
            name = fn.get("name") or tc.get("name") or ""
            cid = tc.get("id") or _nid()
            names[cid] = name
            events.append({"id": _nid(), "type": "tool_called", "data": {"tool": name, "callId": cid, "arguments": _maybe_json(fn.get("arguments", tc.get("arguments")))}})
        if m.get("role") == "tool" and m.get("tool_call_id"):
            text = _block_text(m.get("content"))
            err = isinstance(text, str) and re.match(r"^(error|exception)\b", text, re.I) is not None
            cid = m["tool_call_id"]
            events.append({"id": _nid(), "type": "tool_failed" if err else "tool_completed",
                           "data": {"tool": names.get(cid, m.get("name", "")), "callId": cid, ("error" if err else "result"): _maybe_json(text)}})
        if isinstance(m.get("content"), list):
            for b in m["content"]:
                if not isinstance(b, dict):
                    continue
                if b.get("type") == "tool_use":
                    names[str(b.get("id"))] = str(b.get("name"))
                    events.append({"id": _nid(), "type": "tool_called", "data": {"tool": b.get("name"), "callId": b.get("id"), "arguments": b.get("input")}})
                elif b.get("type") == "tool_result":
                    cid = str(b.get("tool_use_id"))
                    bad = bool(b.get("is_error"))
                    events.append({"id": _nid(), "type": "tool_failed" if bad else "tool_completed",
                                   "data": {"tool": names.get(cid, ""), "callId": cid, ("error" if bad else "result"): _block_text(b.get("content"))}})
    return events


def normalize_trace(result: Optional[Dict[str, Any]]) -> NormalizedTrace:
    trace = (result or {}).get("trace")
    events: List[Dict[str, Any]] = []
    source = "none"
    if isinstance(trace, dict) and isinstance(trace.get("events"), list):
        source, events = "events", [dict(e, id=e.get("id") or _nid()) for e in trace["events"]]
    elif isinstance(trace, dict) and isinstance(trace.get("toolCalls"), list):
        source = "toolCalls"
        for i, tc in enumerate(trace["toolCalls"]):
            cid = tc.get("id") or f"call_{i}"
            events.append({"id": _nid(), "type": "tool_called", "data": {"tool": tc.get("name"), "callId": cid, "arguments": tc.get("arguments")}})
            if tc.get("error") is not None:
                events.append({"id": _nid(), "type": "tool_failed", "data": {"tool": tc.get("name"), "callId": cid, "error": tc["error"]}})
            elif "result" in tc:
                events.append({"id": _nid(), "type": "tool_completed", "data": {"tool": tc.get("name"), "callId": cid, "result": tc["result"]}})
    elif isinstance(trace, dict) and isinstance(trace.get("messages"), list):
        source, events = "messages", from_messages(trace["messages"])

    calls: List[ToolCall] = []
    by_id: Dict[str, ToolCall] = {}
    for e in events:
        d = e.get("data") or {}
        name = str(d.get("tool") or e.get("name") or "")
        if e.get("type") == "tool_called":
            tc = ToolCall(len(calls), str(d.get("callId") or e["id"]), name, d.get("arguments"))
            calls.append(tc)
            by_id[tc.callId] = tc
        elif e.get("type") in ("tool_completed", "tool_failed"):
            cid = str(d["callId"]) if d.get("callId") is not None else None
            tc = by_id.get(cid) if cid else None
            if tc is None:
                tc = next((t for t in reversed(calls) if t.name == name and t.status == "pending"), None)
            if tc:
                if e["type"] == "tool_completed":
                    tc.status, tc.result = "completed", d.get("result")
                else:
                    tc.status, tc.error = "failed", d.get("error")
    handoffs = [{"from": (e.get("data") or {}).get("from"), "to": (e.get("data") or {}).get("to")} for e in events if e.get("type") == "agent_handoff"]

    usage = dict(result["usage"]) if result and isinstance(result.get("usage"), dict) else None
    if usage is None:
        llm = [e for e in events if e.get("type") == "llm_response" and (e.get("data") or {}).get("usage")]
        if llm:
            usage = {"inputTokens": 0, "outputTokens": 0}
            for e in llm:
                u = e["data"]["usage"]
                usage["inputTokens"] += u.get("inputTokens") or 0
                usage["outputTokens"] += u.get("outputTokens") or 0
                if u.get("costUsd") is not None:
                    usage["costUsd"] = usage.get("costUsd", 0) + u["costUsd"]
    if usage is not None and usage.get("totalTokens") is None and (usage.get("inputTokens") is not None or usage.get("outputTokens") is not None):
        usage["totalTokens"] = (usage.get("inputTokens") or 0) + (usage.get("outputTokens") or 0)
    return NormalizedTrace(source != "none", source, events, calls, handoffs, usage)


# ---- sanitizing (mirrors sanitize.ts) ----
_SENSITIVE_KEY = re.compile(r"(api[_-]?key|secret|password|passwd|token|authorization|cookie|private[_-]?key|credential)", re.I)
_VALUE_PATTERNS = [re.compile(p) for p in (
    r"sk-ant-[A-Za-z0-9_-]{10,}", r"sk-[A-Za-z0-9_-]{20,}", r"gh[pousr]_[A-Za-z0-9]{20,}", r"AKIA[0-9A-Z]{16}",
    r"xox[abprs]-[A-Za-z0-9-]{10,}", r"eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}", r"Bearer\s+[A-Za-z0-9._~+/-]{16,}=*")]
REDACTED = "[REDACTED]"


def sanitize(value: Any, redact_fields: Optional[List[str]] = None, _depth: int = 0) -> Any:
    extra = {f.lower() for f in (redact_fields or [])}
    if _depth > 50:
        return "[TRUNCATED]"
    if isinstance(value, str):
        for p in _VALUE_PATTERNS:
            value = p.sub(REDACTED, value)
        return value
    if isinstance(value, list):
        return [sanitize(v, redact_fields, _depth + 1) for v in value]
    if isinstance(value, dict):
        out = {}
        for k, v in value.items():
            if (_SENSITIVE_KEY.search(k) and not re.search(r"tokens$", k, re.I)) or k.lower() in extra:
                out[k] = REDACTED
            else:
                out[k] = sanitize(v, redact_fields, _depth + 1)
        return out
    return value
