import type { Judge, JudgeConfig, JudgeRequest, JudgeVerdict } from "./types.js";

const SYSTEM = `You are an impartial evaluator of AI agent behaviour.
Score the agent's response against the rubric on a scale from 0.0 (completely fails) to 1.0 (fully satisfies).
Respond with ONLY a JSON object: {"score": <number 0..1>, "explanation": "<one or two sentences>"}.`;

function userPrompt(r: JudgeRequest): string {
  const parts = [
    `## Rubric\n${r.rubric}`,
    `## User input\n${typeof r.input === "string" ? r.input : JSON.stringify(r.input, null, 2)}`,
    `## Agent response\n${typeof r.output === "string" ? r.output : JSON.stringify(r.output, null, 2)}`,
  ];
  if (r.reference) parts.push(`## Reference / evidence\n${r.reference}`);
  if (r.context) parts.push(`## Context\n${JSON.stringify(r.context, null, 2)}`);
  if (r.toolCalls?.length) parts.push(`## Tool calls made\n${r.toolCalls.map((t) => `- ${t.name}(${JSON.stringify(t.arguments)}) → ${t.status}`).join("\n")}`);
  return parts.join("\n\n");
}

export function parseVerdict(text: string): { score: number; explanation: string } {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error(`Judge did not return JSON: ${text.slice(0, 200)}`);
  const obj = JSON.parse(m[0]) as { score?: unknown; explanation?: unknown };
  let score = Number(obj.score);
  if (!Number.isFinite(score)) throw new Error(`Judge returned a non-numeric score: ${m[0].slice(0, 200)}`);
  if (score > 1 && score <= 10) score = score / 10; // tolerate 0–10 scales
  return { score: Math.min(1, Math.max(0, score)), explanation: String(obj.explanation ?? "") };
}

/**
 * Deterministic, offline judge for demos and CI without paid APIs. It scores keyword overlap
 * between the rubric/reference and the response. It is a stand-in, not a real judgment.
 */
export function mockJudge(): Judge {
  return {
    name: "mock",
    model: "mock-keyword-overlap",
    async judge(r) {
      const words = (s: string) => new Set(s.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []);
      const target = words(`${r.reference ?? ""} ${r.rubric}`);
      const out = words(typeof r.output === "string" ? r.output : JSON.stringify(r.output ?? ""));
      if (!target.size) return { score: 0.5, explanation: "Mock judge: rubric has no scorable keywords.", latencyMs: 0 };
      let hit = 0;
      for (const w of target) if (out.has(w)) hit++;
      const score = Math.min(1, (hit / target.size) * 2);
      return { score, explanation: `Mock judge: ${hit}/${target.size} rubric keywords present in the response.`, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } };
    },
  };
}

/** Claude judge via the official Anthropic SDK (optional peer dependency). */
export function anthropicJudge(cfg: JudgeConfig): Judge {
  const model = cfg.model ?? "claude-opus-5-5";
  let client: { messages: { create(args: unknown): Promise<any> } } | undefined;
  return {
    name: "anthropic",
    model,
    async judge(r) {
      if (!client) {
        let mod: any;
        try {
          mod = await import("@anthropic-ai/sdk" as string);
        } catch {
          throw new Error('The anthropic judge needs the SDK: npm install @anthropic-ai/sdk');
        }
        const Anthropic = mod.default ?? mod.Anthropic;
        // Zero-arg client resolves ANTHROPIC_API_KEY or an `ant auth login` profile.
        client = cfg.apiKeyEnv ? new Anthropic({ apiKey: process.env[cfg.apiKeyEnv] }) : new Anthropic();
      }
      const started = Date.now();
      const response = await client!.messages.create({
        model,
        max_tokens: 1024,
        system: SYSTEM,
        output_config: { effort: "low" },
        messages: [{ role: "user", content: userPrompt(r) }],
      });
      if (response.stop_reason === "refusal") throw new Error(`Judge model declined to evaluate (${response.stop_details?.category ?? "refusal"}).`);
      const text = (response.content as Array<{ type: string; text?: string }>).filter((b) => b.type === "text").map((b) => b.text).join("");
      const v = parseVerdict(text);
      const usage = { inputTokens: response.usage?.input_tokens, outputTokens: response.usage?.output_tokens } as JudgeVerdict["usage"] & {};
      if (cfg.pricing) usage.costUsd = ((usage.inputTokens ?? 0) * cfg.pricing.inputPerMTok + (usage.outputTokens ?? 0) * cfg.pricing.outputPerMTok) / 1e6;
      return { ...v, raw: text, usage, latencyMs: Date.now() - started };
    },
  };
}

/** Any OpenAI-compatible chat-completions server — e.g. a local Ollama or vLLM model for free, offline judging. */
export function openAICompatibleJudge(cfg: JudgeConfig): Judge {
  const baseUrl = (cfg.baseUrl ?? "http://localhost:11434/v1").replace(/\/$/, "");
  const model = cfg.model ?? "llama3.1";
  return {
    name: "openai-compatible",
    model,
    async judge(r) {
      const started = Date.now();
      const key = cfg.apiKeyEnv ? process.env[cfg.apiKeyEnv] : undefined;
      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify({ model, temperature: 0, messages: [{ role: "system", content: SYSTEM }, { role: "user", content: userPrompt(r) }] }),
      });
      if (!res.ok) throw new Error(`Judge HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      const body = (await res.json()) as { choices: Array<{ message: { content: string } }>; usage?: { prompt_tokens?: number; completion_tokens?: number } };
      const text = body.choices?.[0]?.message?.content ?? "";
      const usage: NonNullable<JudgeVerdict["usage"]> = { inputTokens: body.usage?.prompt_tokens, outputTokens: body.usage?.completion_tokens };
      if (cfg.pricing) usage.costUsd = ((usage.inputTokens ?? 0) * cfg.pricing.inputPerMTok + (usage.outputTokens ?? 0) * cfg.pricing.outputPerMTok) / 1e6;
      return { ...parseVerdict(text), raw: text, usage, latencyMs: Date.now() - started };
    },
  };
}

export function createJudge(cfg?: JudgeConfig | Judge): Judge | undefined {
  if (!cfg) return undefined;
  if ("judge" in cfg) return cfg;
  switch (cfg.provider) {
    case "mock": return mockJudge();
    case "anthropic": return anthropicJudge(cfg);
    case "openai-compatible": return openAICompatibleJudge(cfg);
    default: throw new Error(`Unknown judge provider "${(cfg as JudgeConfig).provider}"`);
  }
}
