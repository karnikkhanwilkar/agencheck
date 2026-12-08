import { spawn } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { PROTOCOL_VERSION, type AgentAdapter, type AgentInfo, type AgentRequest, type AgentResult } from "../protocol/types.js";
import { coerceAgentResult, isAgentInfo } from "../protocol/validate.js";
import { Tracer } from "./tracer.js";

export interface AgentContext {
  sessionId?: string;
  context?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  trace: Tracer;
  signal?: AbortSignal;
}

/** A plain function agent: return the output (or a full AgentResult). */
export type AgentFunction = (input: any, ctx: AgentContext) => unknown | Promise<unknown>;

export class ExecutionNotAuthorizedError extends Error {
  constructor(agentId: string) {
    super(
      `Agent "${agentId}" runs local code. Agencheck never executes an agent process without explicit authorization: ` +
        `set "trusted": true on the agent in agencheck.config.json, or pass --allow-exec on the CLI.`,
    );
  }
}

/** Wraps a function or object as a protocol adapter. Trace events recorded via ctx.trace are attached. */
export function fromFunction(fn: AgentFunction, info?: AgentInfo): AgentAdapter {
  return {
    describe: async () => info,
    async execute(req, opts) {
      const trace = new Tracer();
      try {
        const raw = await fn(req.input, { sessionId: req.sessionId, context: req.context, metadata: req.metadata, trace, signal: opts?.signal });
        const result = coerceAgentResult(raw);
        if (!result.trace && trace.events.length) result.trace = trace.toTrace();
        if (!result.usage && trace.totalUsage()) result.usage = trace.totalUsage();
        return result;
      } catch (e) {
        return {
          status: "error",
          error: { code: (e as { code?: string }).code ?? "agent_exception", message: e instanceof Error ? e.message : String(e) },
          trace: trace.events.length ? trace.toTrace() : undefined,
        };
      }
    },
  };
}

export function toAdapter(agent: AgentAdapter | AgentFunction | { execute: unknown }): AgentAdapter {
  if (typeof agent === "function") return fromFunction(agent as AgentFunction);
  if (agent && typeof (agent as AgentAdapter).execute === "function") return agent as AgentAdapter;
  throw new Error("An agent must be a function or an object with execute(request)");
}

/** Loads a JS/TS-compiled module that exports an agent function or adapter. */
export async function moduleAdapter(file: string, exportName = "default"): Promise<AgentAdapter> {
  const mod = await import(pathToFileURL(path.resolve(file)).href);
  const exp = mod[exportName];
  if (!exp) throw new Error(`${file} has no export "${exportName}"`);
  const info: AgentInfo | undefined = mod.agentInfo ?? mod.info;
  if (typeof exp === "function") return fromFunction(exp, info);
  const adapter = toAdapter(exp);
  if (!adapter.describe && info) adapter.describe = async () => info;
  return adapter;
}

/** Upper bound for the optional capability handshake. */
export const DESCRIBE_TIMEOUT_MS = 5000;

// ---------------- HTTP ----------------

export interface HttpAgentOptions {
  url: string;
  headers?: Record<string, string>;
}

function interpolateEnv(v: string): string {
  return v.replace(/\$\{([A-Z0-9_]+)\}/gi, (_, k) => process.env[k] ?? "");
}

/** Agent behind an HTTP endpoint: POST AgentRequest → AgentResult. Works for any language. */
export function httpAdapter(opts: HttpAgentOptions): AgentAdapter {
  const headers = { "content-type": "application/json", ...Object.fromEntries(Object.entries(opts.headers ?? {}).map(([k, v]) => [k, interpolateEnv(v)])) };
  const post = async (body: unknown, signal?: AbortSignal) => {
    const res = await fetch(opts.url, { method: "POST", headers, body: JSON.stringify(body), signal });
    const text = await res.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { res, json, text };
  };
  return {
    async describe() {
      try {
        const { res, json } = await post({ protocolVersion: PROTOCOL_VERSION, kind: "describe" }, AbortSignal.timeout(DESCRIBE_TIMEOUT_MS));
        return res.ok && isAgentInfo(json) ? json : undefined;
      } catch {
        return undefined;
      }
    },
    async execute(req, o) {
      const { res, json, text } = await post({ protocolVersion: PROTOCOL_VERSION, kind: "execute", ...req }, o?.signal);
      if (json === undefined)
        return { status: "error", error: { code: res.ok ? "invalid_response" : `http_${res.status}`, message: `Agent returned non-JSON (HTTP ${res.status}): ${text.slice(0, 300)}` } };
      if (!res.ok && !(json && typeof json === "object" && "status" in json))
        return { status: "error", error: { code: `http_${res.status}`, message: `HTTP ${res.status}`, details: json } };
      return coerceAgentResult(json);
    },
  };
}

// ---------------- Subprocess ----------------

export interface SubprocessAgentOptions {
  command: string[];
  cwd?: string;
  /** Extra environment variables. The parent environment is NOT inherited beyond a safe allowlist. */
  env?: Record<string, string>;
  /** Parent env vars to pass through by name (e.g. ["OPENAI_API_KEY"]) — opt-in only. */
  passEnv?: string[];
  maxOutputBytes?: number;
}

const SAFE_ENV = ["PATH", "Path", "PATHEXT", "SYSTEMROOT", "SystemRoot", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "LANG", "LC_ALL", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA"];

export function sandboxEnv(extra: Record<string, string> = {}, passEnv: string[] = []): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of [...SAFE_ENV, ...passEnv]) if (process.env[k] !== undefined) env[k] = process.env[k]!;
  return { ...env, PYTHONIOENCODING: "utf-8", PYTHONUNBUFFERED: "1", AGENCHECK: "1", ...extra };
}

function runProcess(opts: SubprocessAgentOptions, payload: unknown, signal?: AbortSignal): Promise<{ code: number | null; stdout: string; stderr: string; aborted: boolean; overflow: boolean }> {
  return new Promise((resolve, reject) => {
    const [cmd, ...args] = opts.command;
    const child = spawn(cmd, args, { cwd: opts.cwd, env: sandboxEnv(opts.env, opts.passEnv), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const limit = opts.maxOutputBytes ?? 10 * 1024 * 1024;
    let stdout = "", stderr = "", size = 0, aborted = false, overflow = false;
    const kill = () => { try { child.kill("SIGKILL"); } catch { /* already gone */ } };
    const onAbort = () => { aborted = true; kill(); };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (d: Buffer) => { size += d.length; if (size > limit) { overflow = true; kill(); } else stdout += d.toString("utf8"); });
    child.stderr.on("data", (d: Buffer) => { if (stderr.length < 64 * 1024) stderr += d.toString("utf8"); });
    child.on("error", (e) => { signal?.removeEventListener("abort", onAbort); reject(e); });
    child.on("close", (code) => { signal?.removeEventListener("abort", onAbort); resolve({ code, stdout, stderr, aborted, overflow }); });
    child.stdin.on("error", () => { /* agent may exit before reading stdin */ });
    child.stdin.end(JSON.stringify(payload) + "\n");
  });
}

function parseLastJson(stdout: string): unknown {
  const t = stdout.trim();
  if (!t) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    const lines = t.split(/\r?\n/).filter((l) => l.trim());
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        return JSON.parse(lines[i]);
      } catch { /* keep looking */ }
    }
  }
  return undefined;
}

/**
 * Agent run as an external process (any language). One process per request: the request is
 * written to stdin as JSON, the AgentResult is read from stdout. Env is scrubbed of secrets.
 */
export function subprocessAdapter(opts: SubprocessAgentOptions): AgentAdapter {
  return {
    async describe() {
      try {
        // The handshake is optional: an agent that ignores it must not stall the run.
        const r = await runProcess(opts, { protocolVersion: PROTOCOL_VERSION, kind: "describe" }, AbortSignal.timeout(DESCRIBE_TIMEOUT_MS));
        if (r.aborted) return undefined;
        const json = parseLastJson(r.stdout);
        return isAgentInfo(json) ? json : undefined;
      } catch {
        return undefined;
      }
    },
    async execute(req, o) {
      let r;
      try {
        r = await runProcess(opts, { protocolVersion: PROTOCOL_VERSION, kind: "execute", ...req }, o?.signal);
      } catch (e) {
        return { status: "error", error: { code: "spawn_failed", message: `Could not start ${opts.command[0]}: ${(e as Error).message}` } };
      }
      if (r.aborted) return { status: "error", error: { code: "aborted", message: "Process was terminated (timeout or cancellation)." } };
      if (r.overflow) return { status: "error", error: { code: "output_limit", message: "Agent exceeded the stdout size limit." } };
      const json = parseLastJson(r.stdout);
      if (json === undefined)
        return { status: "error", error: { code: "invalid_response", message: `Process exited with code ${r.code} without a JSON result. stderr: ${r.stderr.slice(-500)}` } };
      const result = coerceAgentResult(json);
      if (r.code !== 0 && result.status === "success")
        result.metadata = { ...result.metadata, exitCode: r.code };
      return result;
    },
  };
}

export type { AgentRequest, AgentResult };
