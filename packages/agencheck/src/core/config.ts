import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import type { AgentAdapter } from "../protocol/types.js";
import { ExecutionNotAuthorizedError, httpAdapter, moduleAdapter, subprocessAdapter } from "../adapters/adapters.js";
import type { MetricSpec } from "./metrics/types.js";
import type { JudgeConfig } from "./judges/types.js";

export type AgentConfig =
  | { type: "http"; url: string; headers?: Record<string, string>; description?: string }
  | { type: "subprocess"; command: string[]; cwd?: string; env?: Record<string, string>; passEnv?: string[]; trusted?: boolean; description?: string }
  | { type: "module"; path: string; export?: string; trusted?: boolean; description?: string };

export interface RunnerConfig {
  concurrency?: number;
  timeoutMs?: number;
  retries?: number;
  repetitions?: number;
  /** Fraction of repetitions that must pass for a case to pass (default 1 = all). */
  passThreshold?: number;
}

export interface AgencheckConfig {
  agents: Record<string, AgentConfig>;
  datasets?: Record<string, string>;
  metrics?: MetricSpec[];
  runner?: RunnerConfig;
  judge?: JudgeConfig;
  redactFields?: string[];
  outputDir?: string;
}

export const CONFIG_FILE = "agencheck.config.json";

export interface LoadedConfig {
  config: AgencheckConfig;
  file?: string;
  root: string;
}

export async function loadConfig(cwd = process.cwd(), file?: string): Promise<LoadedConfig> {
  const target = file ? path.resolve(cwd, file) : path.join(cwd, CONFIG_FILE);
  if (!existsSync(target)) {
    if (file) throw new Error(`Config file not found: ${target}`);
    return { config: { agents: {} }, root: cwd };
  }
  let config: AgencheckConfig;
  try {
    config = JSON.parse(await readFile(target, "utf8"));
  } catch (e) {
    throw new Error(`Invalid JSON in ${target}: ${(e as Error).message}`);
  }
  const issues = validateConfig(config);
  if (issues.length) throw new Error(`Invalid config ${target}:\n  - ${issues.join("\n  - ")}`);
  return { config, file: target, root: path.dirname(target) };
}

export function validateConfig(c: AgencheckConfig): string[] {
  const issues: string[] = [];
  if (!c || typeof c !== "object") return ["config must be an object"];
  if (!c.agents || typeof c.agents !== "object") issues.push('"agents" must be an object');
  for (const [id, a] of Object.entries(c.agents ?? {})) {
    if (a.type === "http") { if (typeof a.url !== "string") issues.push(`agents.${id}.url is required`); }
    else if (a.type === "subprocess") { if (!Array.isArray(a.command) || !a.command.length) issues.push(`agents.${id}.command must be a non-empty array`); }
    else if (a.type === "module") { if (typeof a.path !== "string") issues.push(`agents.${id}.path is required`); }
    else issues.push(`agents.${id}.type must be "http", "subprocess" or "module"`);
  }
  const r = c.runner ?? {};
  for (const k of ["concurrency", "timeoutMs", "retries", "repetitions"] as const)
    if (r[k] !== undefined && (typeof r[k] !== "number" || r[k]! < 0)) issues.push(`runner.${k} must be a non-negative number`);
  return issues;
}

/** Whether running this agent executes local code (and therefore needs authorization). */
export function executesLocalCode(a: AgentConfig): boolean {
  return a.type === "subprocess" || a.type === "module";
}

export async function createAdapter(id: string, a: AgentConfig, root: string, opts: { allowExec?: boolean } = {}): Promise<AgentAdapter> {
  if (executesLocalCode(a) && !(a as { trusted?: boolean }).trusted && !opts.allowExec) throw new ExecutionNotAuthorizedError(id);
  let adapter: AgentAdapter;
  if (a.type === "http") adapter = httpAdapter({ url: a.url, headers: a.headers });
  else if (a.type === "subprocess")
    adapter = subprocessAdapter({ command: a.command, cwd: a.cwd ? path.resolve(root, a.cwd) : root, env: a.env, passEnv: a.passEnv });
  else adapter = await moduleAdapter(path.resolve(root, a.path), a.export);
  adapter.id = id;
  return adapter;
}

export function resolveDataset(cfg: LoadedConfig, nameOrPath: string): { id: string; path: string } {
  const named = cfg.config.datasets?.[nameOrPath];
  if (named) return { id: nameOrPath, path: path.resolve(cfg.root, named) };
  const p = path.resolve(cfg.root, nameOrPath);
  if (!existsSync(p)) throw new Error(`Dataset "${nameOrPath}" is neither a configured dataset nor an existing file.`);
  return { id: path.basename(p).replace(/\.(jsonl?|ndjson)$/i, ""), path: p };
}
