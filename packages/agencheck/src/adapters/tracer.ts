import { randomUUID } from "node:crypto";
import type { AgentTrace, TokenUsage, TraceEvent, TraceEventType } from "../protocol/types.js";

/**
 * Records protocol trace events from inside an agent. Wrap tool calls with `tool()` and
 * Agencheck sees tool_called / tool_completed / tool_failed automatically.
 */
export class Tracer {
  readonly events: TraceEvent[] = [];
  private usage: TokenUsage | undefined;

  event(type: TraceEventType, data?: Record<string, unknown>, opts: { name?: string; parentId?: string } = {}): string {
    const id = randomUUID();
    this.events.push({ id, type, timestamp: new Date().toISOString(), data, ...opts });
    return id;
  }

  async tool<T>(name: string, args: unknown, fn: () => T | Promise<T>): Promise<T> {
    const callId = randomUUID();
    this.event("tool_called", { tool: name, callId, arguments: args });
    try {
      const result = await fn();
      this.event("tool_completed", { tool: name, callId, result });
      return result;
    } catch (e) {
      this.event("tool_failed", { tool: name, callId, error: e instanceof Error ? e.message : String(e) });
      throw e;
    }
  }

  llm(model: string, usage: TokenUsage): void {
    this.event("llm_response", { model, usage });
    this.usage = {
      inputTokens: (this.usage?.inputTokens ?? 0) + (usage.inputTokens ?? 0),
      outputTokens: (this.usage?.outputTokens ?? 0) + (usage.outputTokens ?? 0),
      costUsd: usage.costUsd !== undefined ? (this.usage?.costUsd ?? 0) + usage.costUsd : this.usage?.costUsd,
      model,
    };
  }

  handoff(from: string, to: string): void {
    this.event("agent_handoff", { from, to });
  }

  memory(op: "read" | "write", key: string, value?: unknown): void {
    this.event(op === "read" ? "memory_read" : "memory_write", { key, value });
  }

  toTrace(): AgentTrace {
    return { events: [...this.events] };
  }

  totalUsage(): TokenUsage | undefined {
    return this.usage;
  }
}
