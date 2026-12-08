/**
 * Agencheck Universal Agent Protocol — TypeScript binding.
 *
 * The language-neutral source of truth is the JSON Schemas in packages/protocol/schemas.
 * These interfaces implement the same contract. Python mirrors them in agencheck/protocol.py.
 */

export const PROTOCOL_VERSION = "1.0";
export const REPORT_SCHEMA_VERSION = "1.0";

/** Sent to an agent. `kind` defaults to "execute". Never contains expected results. */
export interface AgentRequest {
  protocolVersion?: string;
  kind?: "execute";
  input: unknown;
  sessionId?: string;
  context?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

/** Capability handshake request. Agents that don't support it may return an error. */
export interface AgentDescribeRequest {
  protocolVersion: string;
  kind: "describe";
}

/**
 * Compatibility levels (PRD §7.2):
 * 1 Basic        — input/output only
 * 2 Instrumented — tool calls and execution traces
 * 3 Advanced     — handoffs, memory events, detailed trajectories
 * 4 Controlled   — sandboxed execution, repeatability, side-effect verification
 */
export type CompatibilityLevel = 1 | 2 | 3 | 4;

export interface AgentCapabilities {
  level?: CompatibilityLevel;
  traces?: boolean;
  toolCalls?: boolean;
  handoffs?: boolean;
  memory?: boolean;
  tokenUsage?: boolean;
  sessions?: boolean;
  mockTools?: boolean;
}

export interface AgentInfo {
  name: string;
  version?: string;
  protocolVersion?: string;
  framework?: string;
  description?: string;
  capabilities?: AgentCapabilities;
}

export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  costUsd?: number;
  model?: string;
}

export interface AgentError {
  code: string;
  message: string;
  details?: unknown;
}

export interface AgentResult {
  status: "success" | "error";
  output?: unknown;
  error?: AgentError;
  trace?: AgentTrace;
  usage?: TokenUsage;
  metadata?: Record<string, unknown>;
}

export const TRACE_EVENT_TYPES = [
  "agent_started",
  "agent_completed",
  "llm_request",
  "llm_response",
  "tool_called",
  "tool_completed",
  "tool_failed",
  "agent_handoff",
  "memory_read",
  "memory_write",
  "exception",
  "custom",
] as const;
export type TraceEventType = (typeof TRACE_EVENT_TYPES)[number];

/**
 * A single execution event. Conventional `data` fields:
 *  tool_called    { tool, arguments, callId }
 *  tool_completed { tool, callId, result }
 *  tool_failed    { tool, callId, error }
 *  llm_response   { model, usage: TokenUsage }
 *  agent_handoff  { from, to }
 *  memory_read / memory_write { key, value }
 *  exception      { message, code }
 */
export interface TraceEvent {
  id: string;
  type: TraceEventType;
  timestamp: string;
  parentId?: string;
  name?: string;
  data?: Record<string, unknown>;
}

export interface AgentTrace {
  events?: TraceEvent[];
  /** Simplified alternative accepted by the normalizer. */
  toolCalls?: SimpleToolCall[];
  /** Basic OpenTelemetry span export (JSON) accepted by the normalizer. */
  otelSpans?: OtelSpan[];
  /**
   * A chat transcript, in OpenAI format (assistant `tool_calls` + `role: "tool"` replies) or
   * Anthropic format (`tool_use` / `tool_result` content blocks). Most frameworks can export this.
   */
  messages?: ChatMessage[];
}

export interface ChatMessage {
  role: string;
  content?: unknown;
  tool_calls?: Array<{ id?: string; type?: string; function?: { name: string; arguments?: string | Record<string, unknown> }; name?: string; arguments?: unknown }>;
  tool_call_id?: string;
  name?: string;
  usage?: TokenUsage | { input_tokens?: number; output_tokens?: number; prompt_tokens?: number; completion_tokens?: number };
}

export interface SimpleToolCall {
  name: string;
  arguments?: unknown;
  result?: unknown;
  error?: unknown;
  id?: string;
}

export interface OtelSpan {
  name: string;
  spanId?: string;
  parentSpanId?: string;
  startTimeUnixNano?: string | number;
  endTimeUnixNano?: string | number;
  attributes?: Record<string, unknown> | Array<{ key: string; value: unknown }>;
  status?: { code?: number | string; message?: string };
}

export interface AgentAdapter {
  id?: string;
  /** One-time preparation (e.g. starting a sandbox) measured separately from per-case latency. */
  setup?(): Promise<{ setupMs: number } | void>;
  describe?(): Promise<AgentInfo | undefined>;
  execute(request: AgentRequest, options?: { signal?: AbortSignal }): Promise<AgentResult>;
  close?(): Promise<void>;
}
