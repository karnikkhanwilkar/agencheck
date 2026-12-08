import { TRACE_EVENT_TYPES, type AgentResult, type AgentInfo } from "./types.js";

export interface ValidationIssue {
  path: string;
  message: string;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Validates an AgentResult against the protocol contract (mirrors agent-result.schema.json). */
export function validateAgentResult(value: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!isObj(value)) return [{ path: "$", message: "result must be a JSON object" }];
  if (value.status !== "success" && value.status !== "error")
    issues.push({ path: "$.status", message: 'status must be "success" or "error"' });
  if (value.status === "error") {
    const e = value.error;
    if (!isObj(e) || typeof e.code !== "string" || typeof e.message !== "string")
      issues.push({ path: "$.error", message: "error results need error.code and error.message strings" });
  }
  if (value.trace !== undefined) {
    if (!isObj(value.trace)) issues.push({ path: "$.trace", message: "trace must be an object" });
    else {
      const ev = value.trace.events;
      if (ev !== undefined) {
        if (!Array.isArray(ev)) issues.push({ path: "$.trace.events", message: "events must be an array" });
        else
          ev.forEach((e, i) => {
            if (!isObj(e)) return issues.push({ path: `$.trace.events[${i}]`, message: "event must be an object" });
            if (!(TRACE_EVENT_TYPES as readonly string[]).includes(String(e.type)))
              issues.push({ path: `$.trace.events[${i}].type`, message: `unknown event type "${String(e.type)}"` });
          });
      }
      const tc = value.trace.toolCalls;
      if (tc !== undefined && (!Array.isArray(tc) || tc.some((t) => !isObj(t) || typeof t.name !== "string")))
        issues.push({ path: "$.trace.toolCalls", message: "toolCalls must be an array of {name, arguments?}" });
    }
  }
  if (value.usage !== undefined && !isObj(value.usage))
    issues.push({ path: "$.usage", message: "usage must be an object" });
  return issues;
}

export function validateAgentInfo(value: unknown): ValidationIssue[] {
  if (!isObj(value)) return [{ path: "$", message: "agent info must be an object" }];
  const issues: ValidationIssue[] = [];
  if (typeof value.name !== "string") issues.push({ path: "$.name", message: "name is required" });
  if (value.capabilities !== undefined && !isObj(value.capabilities))
    issues.push({ path: "$.capabilities", message: "capabilities must be an object" });
  return issues;
}

/** Coerces whatever an agent returned into a protocol AgentResult. */
export function coerceAgentResult(raw: unknown): AgentResult {
  if (isObj(raw) && (raw.status === "success" || raw.status === "error") && validateAgentResult(raw).length === 0)
    return raw as unknown as AgentResult;
  if (isObj(raw) && (raw.status === "success" || raw.status === "error")) {
    const issues = validateAgentResult(raw);
    return {
      status: "error",
      error: { code: "protocol_violation", message: issues.map((i) => `${i.path}: ${i.message}`).join("; "), details: raw },
    };
  }
  return { status: "success", output: raw };
}

export function isAgentInfo(v: unknown): v is AgentInfo {
  return validateAgentInfo(v).length === 0;
}
