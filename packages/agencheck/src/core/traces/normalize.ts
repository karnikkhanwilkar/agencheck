import type { AgentResult, AgentTrace, ChatMessage, OtelSpan, TokenUsage, TraceEvent, TraceEventType } from "../../protocol/types.js";

export interface ToolCall {
  index: number;
  callId: string;
  name: string;
  arguments: unknown;
  status: "completed" | "failed" | "pending";
  result?: unknown;
  error?: unknown;
}

/**
 * A normalized trace. `available` is false when the agent supplied no trace at all —
 * metrics must then return not_evaluable instead of assuming "no tools were called".
 */
export interface NormalizedTrace {
  available: boolean;
  source: "events" | "toolCalls" | "otel" | "messages" | "none";
  events: TraceEvent[];
  toolCalls: ToolCall[];
  handoffs: Array<{ from?: string; to?: string }>;
  usage?: TokenUsage;
}

let counter = 0;
const nextId = () => `evt_${(++counter).toString(36)}`;
const now = () => new Date().toISOString();

function nanosToIso(v: string | number | undefined): string {
  if (v === undefined) return now();
  const ms = Number(BigInt(String(v)) / 1_000_000n);
  return new Date(ms).toISOString();
}

function otelAttrs(span: OtelSpan): Record<string, unknown> {
  const a = span.attributes;
  if (!a) return {};
  if (Array.isArray(a)) {
    const out: Record<string, unknown> = {};
    for (const { key, value } of a) {
      const v = value as Record<string, unknown> | undefined;
      out[key] = v && typeof v === "object" ? (v.stringValue ?? v.intValue ?? v.doubleValue ?? v.boolValue ?? v) : v;
    }
    return out;
  }
  return a;
}

function parseMaybeJson(v: unknown): unknown {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

/** Maps OpenTelemetry GenAI semantic-convention spans onto Agencheck events. */
function fromOtel(spans: OtelSpan[]): TraceEvent[] {
  const events: TraceEvent[] = [];
  for (const span of spans) {
    const attrs = otelAttrs(span);
    const id = span.spanId ?? nextId();
    const failed = span.status?.code === 2 || span.status?.code === "STATUS_CODE_ERROR" || span.status?.code === "ERROR";
    const tool = (attrs["gen_ai.tool.name"] ?? attrs["tool.name"]) as string | undefined;
    if (tool) {
      const callId = String(attrs["gen_ai.tool.call.id"] ?? id);
      events.push({
        id: `${id}:call`, type: "tool_called", timestamp: nanosToIso(span.startTimeUnixNano), parentId: span.parentSpanId,
        data: { tool, callId, arguments: parseMaybeJson(attrs["gen_ai.tool.call.arguments"] ?? attrs["tool.arguments"]) },
      });
      events.push({
        id: `${id}:end`, type: failed ? "tool_failed" : "tool_completed", timestamp: nanosToIso(span.endTimeUnixNano),
        parentId: span.parentSpanId,
        data: failed
          ? { tool, callId, error: span.status?.message ?? "tool span failed" }
          : { tool, callId, result: parseMaybeJson(attrs["gen_ai.tool.call.result"] ?? attrs["tool.result"]) },
      });
    } else if (attrs["gen_ai.request.model"] || attrs["gen_ai.operation.name"] === "chat") {
      events.push({
        id, type: "llm_response", timestamp: nanosToIso(span.endTimeUnixNano), parentId: span.parentSpanId,
        data: {
          model: attrs["gen_ai.response.model"] ?? attrs["gen_ai.request.model"],
          usage: {
            inputTokens: num(attrs["gen_ai.usage.input_tokens"]),
            outputTokens: num(attrs["gen_ai.usage.output_tokens"]),
          },
        },
      });
    } else {
      events.push({ id, type: failed ? "exception" : "custom", name: span.name, timestamp: nanosToIso(span.startTimeUnixNano), parentId: span.parentSpanId, data: attrs });
    }
  }
  return events;
}

const num = (v: unknown) => (v === undefined || v === null || v === "" ? undefined : Number(v));

function blockText(content: unknown): unknown {
  if (Array.isArray(content)) {
    const texts = content.map((b) => (b && typeof b === "object" && "text" in b ? (b as { text: unknown }).text : b));
    return texts.length === 1 ? texts[0] : texts;
  }
  return content;
}

/** OpenAI chat and Anthropic Messages transcripts → canonical events. */
export function fromMessages(messages: ChatMessage[]): TraceEvent[] {
  const events: TraceEvent[] = [];
  const names = new Map<string, string>();
  for (const m of messages) {
    // LLM usage attached to an assistant message
    const u = m.usage as Record<string, number> | undefined;
    if (m.role === "assistant" && u) {
      events.push({ id: nextId(), type: "llm_response", timestamp: now(), data: { usage: { inputTokens: u.inputTokens ?? u.input_tokens ?? u.prompt_tokens, outputTokens: u.outputTokens ?? u.output_tokens ?? u.completion_tokens, costUsd: u.costUsd } } });
    }
    // OpenAI: assistant.tool_calls
    for (const tc of m.tool_calls ?? []) {
      const name = tc.function?.name ?? tc.name ?? "";
      const callId = tc.id ?? nextId();
      names.set(callId, name);
      events.push({ id: nextId(), type: "tool_called", timestamp: now(), data: { tool: name, callId, arguments: parseMaybeJson(tc.function?.arguments ?? tc.arguments) } });
    }
    // OpenAI: role "tool"
    if (m.role === "tool" && m.tool_call_id) {
      const text = blockText(m.content);
      const isErr = typeof text === "string" && /^(error|exception)\b/i.test(text);
      events.push({ id: nextId(), type: isErr ? "tool_failed" : "tool_completed", timestamp: now(), data: { tool: names.get(m.tool_call_id) ?? m.name ?? "", callId: m.tool_call_id, [isErr ? "error" : "result"]: parseMaybeJson(text) } });
    }
    // Anthropic: content blocks
    if (Array.isArray(m.content)) {
      for (const b of m.content as Array<Record<string, unknown>>) {
        if (!b || typeof b !== "object") continue;
        if (b.type === "tool_use") {
          names.set(String(b.id), String(b.name));
          events.push({ id: nextId(), type: "tool_called", timestamp: now(), data: { tool: b.name, callId: b.id, arguments: b.input } });
        } else if (b.type === "tool_result") {
          const id = String(b.tool_use_id);
          events.push({ id: nextId(), type: b.is_error ? "tool_failed" : "tool_completed", timestamp: now(), data: { tool: names.get(id) ?? "", callId: id, [b.is_error ? "error" : "result"]: blockText(b.content) } });
        }
      }
    }
  }
  return events;
}

function fromSimple(trace: AgentTrace): TraceEvent[] {
  const events: TraceEvent[] = [];
  (trace.toolCalls ?? []).forEach((tc, i) => {
    const callId = tc.id ?? `call_${i}`;
    events.push({ id: nextId(), type: "tool_called", timestamp: now(), data: { tool: tc.name, callId, arguments: tc.arguments } });
    if (tc.error !== undefined && tc.error !== null)
      events.push({ id: nextId(), type: "tool_failed", timestamp: now(), data: { tool: tc.name, callId, error: tc.error } });
    else if ("result" in tc)
      events.push({ id: nextId(), type: "tool_completed", timestamp: now(), data: { tool: tc.name, callId, result: tc.result } });
  });
  return events;
}

export function normalizeTrace(result: AgentResult | undefined): NormalizedTrace {
  const trace = result?.trace;
  let events: TraceEvent[] = [];
  let source: NormalizedTrace["source"] = "none";
  if (trace && Array.isArray(trace.events)) {
    source = "events";
    events = trace.events.map((e) => ({ ...e, id: e.id ?? nextId(), timestamp: e.timestamp ?? now(), type: e.type as TraceEventType }));
  } else if (trace && Array.isArray(trace.toolCalls)) {
    source = "toolCalls";
    events = fromSimple(trace);
  } else if (trace && Array.isArray(trace.otelSpans)) {
    source = "otel";
    events = fromOtel(trace.otelSpans);
  } else if (trace && Array.isArray(trace.messages)) {
    source = "messages";
    events = fromMessages(trace.messages);
  }

  const toolCalls: ToolCall[] = [];
  const byCallId = new Map<string, ToolCall>();
  for (const e of events) {
    const d = (e.data ?? {}) as Record<string, unknown>;
    const name = String(d.tool ?? e.name ?? "");
    if (e.type === "tool_called") {
      const tc: ToolCall = { index: toolCalls.length, callId: String(d.callId ?? e.id), name, arguments: d.arguments, status: "pending" };
      toolCalls.push(tc);
      byCallId.set(tc.callId, tc);
    } else if (e.type === "tool_completed" || e.type === "tool_failed") {
      const callId = d.callId !== undefined ? String(d.callId) : undefined;
      const tc = (callId && byCallId.get(callId)) || [...toolCalls].reverse().find((t) => t.name === name && t.status === "pending");
      if (tc) {
        tc.status = e.type === "tool_completed" ? "completed" : "failed";
        if (e.type === "tool_completed") tc.result = d.result;
        else tc.error = d.error;
      }
    }
  }

  const handoffs = events
    .filter((e) => e.type === "agent_handoff")
    .map((e) => ({ from: e.data?.from as string | undefined, to: e.data?.to as string | undefined }));

  // Token usage: explicit result.usage wins; otherwise sum llm_response events.
  let usage: TokenUsage | undefined = result?.usage ? { ...result.usage } : undefined;
  if (!usage) {
    const llm = events.filter((e) => e.type === "llm_response" && e.data?.usage);
    if (llm.length) {
      usage = { inputTokens: 0, outputTokens: 0 };
      for (const e of llm) {
        const u = e.data!.usage as TokenUsage;
        usage.inputTokens! += u.inputTokens ?? 0;
        usage.outputTokens! += u.outputTokens ?? 0;
        if (u.costUsd !== undefined) usage.costUsd = (usage.costUsd ?? 0) + u.costUsd;
      }
    }
  }
  if (usage && usage.totalTokens === undefined && (usage.inputTokens !== undefined || usage.outputTokens !== undefined))
    usage.totalTokens = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);

  return { available: source !== "none", source, events, toolCalls, handoffs, usage };
}
