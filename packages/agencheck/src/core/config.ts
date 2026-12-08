import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import type { AgentAdapter } from "../protocol/types.js";
import { ExecutionNotAuthorizedError, httpAdapter, moduleAdapter, subprocessAdapter } from "../adapters/adapters.js";
import { dockerExecAdapter, workerModuleAdapter } from "../adapters/isolated.js";
import type { MetricSpec } from "./metrics/types.js";
import type { JudgeConfig } from "./judges/types.js";

export interface DockerSandbox {
  type: "docker";
  image: string;
  /** Allow network access (default false: --network none). */
  network?: boolean;
  memory?: string;
  cpus?: string | number;
  pidsLimit?: number;
  /** Host directory mounted at /agent (default: the agent's cwd). */
  mount?: string;
  /** Mount read-only and use a read-only root filesystem (default true). */
  readOnly?: boolean;
  env?: Record<string, string>;
  /** "warm" (default): one container per run, requests via `docker exec`, start-up excluded from latency.
   *  "fresh": a new container per request (strongest isolation, start-up counted in latency). */
  mode?: "warm" | "fresh";
}

export type AgentConfig =
  | { type: "http"; url: string; headers?: Record<string, string>; description?: string }
  | { type: "subprocess"; command: string[]; cwd?: string; env?: Record<string, string>; passEnv?: string[]; trusted?: boolean; sandbox?: DockerSandbox; description?: string }
  | { type: "module"; path: string; export?: string; trusted?: boolean; description?: string;
      /** "worker" (default): run in a worker thread that is terminated on timeout. "inline": same thread (cannot be stopped). */
      isolation?: "worker" | "inline" }
  | { type: "python"; path: string; python?: string; env?: Record<string, string>; passEnv?: string[]; trusted?: boolean; description?: string };

/** Wraps a command in `docker run` with no network, read-only filesystem, dropped capabilities and resource limits. */
export function dockerCommand(command: string[], sb: DockerSandbox, root: string, cwd?: string): string[] {
  return ["docker", "run", "--rm", "-i", ...dockerRunArgs(sb, root, cwd), sb.image, ...command];
}

/** Isolation flags shared by fresh (`docker run` per request) and warm (`docker exec`) modes. */
export function dockerRunArgs(sb: DockerSandbox, root: string, cwd?: string): string[] {
  if (!sb.image) throw new Error('sandbox.image is required for {"type": "docker"}');
  const mount = path.resolve(root, sb.mount ?? cwd ?? ".");
  const ro = sb.readOnly !== false;
  return [
    "--init",
    "--network", sb.network ? "bridge" : "none",
    "--memory", String(sb.memory ?? "512m"), "--cpus", String(sb.cpus ?? "1"), "--pids-limit", String(sb.pidsLimit ?? 256),
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "-v", `${mount}:/agent${ro ? ":ro" : ""}`, "-w", "/agent",
    "-e", "AGENCHECK=1", "-e", "PYTHONUNBUFFERED=1", "-e", "PYTHONIOENCODING=utf-8",
    ...(ro ? ["--read-only", "--tmpfs", "/tmp:rw,size=64m"] : []),
    ...Object.entries(sb.env ?? {}).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
  ];
}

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
  /** Production-monitoring policy for `agencheck monitor` (see core/monitor). */
  monitor?: import("./monitor/monitor.js").MonitorPolicy;
  /** Scheduled evaluations for `agencheck schedule`. */
  schedules?: import("./schedule/schedule.js").Schedule[];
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
    else if (a.type === "module" || a.type === "python") { if (typeof a.path !== "string") issues.push(`agents.${id}.path is required`); }
    else issues.push(`agents.${id}.type must be "http", "subprocess", "module" or "python"`);
    if (a.type === "subprocess" && a.sandbox && (a.sandbox.type !== "docker" || !a.sandbox.image)) issues.push(`agents.${id}.sandbox must be {"type": "docker", "image": "..."}`);
  }
  const r = c.runner ?? {};
  for (const k of ["concurrency", "timeoutMs", "retries", "repetitions"] as const)
    if (r[k] !== undefined && (typeof r[k] !== "number" || r[k]! < 0)) issues.push(`runner.${k} must be a non-negative number`);
  return issues;
}

/** Whether running this agent executes local code (and therefore needs authorization). */
export function executesLocalCode(a: AgentConfig): boolean {
  return a.type === "subprocess" || a.type === "module" || a.type === "python";
}

export async function createAdapter(id: string, a: AgentConfig, root: string, opts: { allowExec?: boolean } = {}): Promise<AgentAdapter> {
  if (executesLocalCode(a) && !(a as { trusted?: boolean }).trusted && !opts.allowExec) throw new ExecutionNotAuthorizedError(id);
  let adapter: AgentAdapter;
  if (a.type === "http") adapter = httpAdapter({ url: a.url, headers: a.headers });
  else if (a.type === "subprocess" && a.sandbox)
    adapter = a.sandbox.mode === "fresh"
      ? subprocessAdapter({ command: dockerCommand(a.command, a.sandbox, root, a.cwd), cwd: root })
      : dockerExecAdapter(dockerRunArgs(a.sandbox, root, a.cwd), a.sandbox.image, a.command);
  else if (a.type === "subprocess")
    adapter = subprocessAdapter({ command: a.command, cwd: a.cwd ? path.resolve(root, a.cwd) : root, env: a.env, passEnv: a.passEnv });
  else if (a.type === "python")
    // Plain Python callable: `file.py:function`, served by the agencheck Python package.
    adapter = subprocessAdapter({ command: [a.python ?? "python", "-m", "agencheck.serve", a.path], cwd: root, env: a.env, passEnv: ["PYTHONPATH", ...(a.passEnv ?? [])] });
  else if (a.type === "module")
    adapter = a.isolation === "inline" ? await moduleAdapter(path.resolve(root, a.path), a.export) : workerModuleAdapter(path.resolve(root, a.path), a.export);
  else throw new Error(`Unknown agent type for "${id}"`);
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
