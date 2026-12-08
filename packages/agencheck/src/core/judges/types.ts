export interface JudgeRequest {
  rubric: string;
  input: unknown;
  output: unknown;
  reference?: string;
  context?: Record<string, unknown>;
  toolCalls?: Array<{ name: string; arguments: unknown; status: string }>;
}

export interface JudgeVerdict {
  /** Normalized to [0, 1]. */
  score: number;
  explanation: string;
  raw?: unknown;
  usage?: { inputTokens?: number; outputTokens?: number; costUsd?: number };
  latencyMs?: number;
}

/** Provider-independent judge interface (FR-05). */
export interface Judge {
  name: string;
  model?: string;
  judge(request: JudgeRequest): Promise<JudgeVerdict>;
}

export interface JudgeConfig {
  provider: "mock" | "anthropic" | "openai-compatible";
  model?: string;
  baseUrl?: string;
  apiKeyEnv?: string;
  /** Pricing for cost tracking, USD per million tokens. */
  pricing?: { inputPerMTok: number; outputPerMTok: number };
}
