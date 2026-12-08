/**
 * Redacts secrets from anything that will be written to disk or printed (PRD §10, items 4–6).
 * Keys that look sensitive are replaced wholesale; string values are scanned for token patterns.
 */
const SENSITIVE_KEY = /(api[_-]?key|secret|password|passwd|token|authorization|cookie|private[_-]?key|credential)/i;

const VALUE_PATTERNS: RegExp[] = [
  /sk-ant-[A-Za-z0-9_-]{10,}/g, // Anthropic
  /sk-[A-Za-z0-9_-]{20,}/g, // OpenAI-style
  /gh[pousr]_[A-Za-z0-9]{20,}/g, // GitHub
  /AKIA[0-9A-Z]{16}/g, // AWS access key id
  /xox[abprs]-[A-Za-z0-9-]{10,}/g, // Slack
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, // JWT
  /Bearer\s+[A-Za-z0-9._~+/-]{16,}=*/g,
];

export const REDACTED = "[REDACTED]";

export interface SanitizeOptions {
  /** Extra field names (exact, case-insensitive) or dotted paths to redact. */
  redactFields?: string[];
}

export function redactString(s: string): string {
  let out = s;
  for (const p of VALUE_PATTERNS) out = out.replace(p, REDACTED);
  return out;
}

export function sanitize<T>(value: T, options: SanitizeOptions = {}, path = ""): T {
  const extra = new Set((options.redactFields ?? []).map((f) => f.toLowerCase()));
  const walk = (v: unknown, p: string, depth: number): unknown => {
    if (depth > 50) return "[TRUNCATED]";
    if (typeof v === "string") return redactString(v);
    if (Array.isArray(v)) return v.map((x, i) => walk(x, `${p}[${i}]`, depth + 1));
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        const kp = p ? `${p}.${k}` : k;
        // Plural "...tokens" keys (inputTokens, max_tokens) are usage counts, not secrets.
        if (SENSITIVE_KEY.test(k) && !/tokens$/i.test(k)) out[k] = REDACTED;
        else if (extra.has(k.toLowerCase()) || extra.has(kp.toLowerCase())) out[k] = REDACTED;
        else out[k] = walk(val, kp, depth + 1);
      }
      return out;
    }
    return v;
  };
  return walk(value, path, 0) as T;
}
