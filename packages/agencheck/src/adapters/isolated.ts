import { Worker } from "node:worker_threads";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AgentAdapter, AgentInfo, AgentResult } from "../protocol/types.js";
import { subprocessAdapter } from "./adapters.js";

/** module-worker.js sits next to this file in dist/. When running from src/ (tests), use the built copy. */
function resolveWorkerUrl(): URL {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const local = path.join(here, "module-worker.js");
  if (existsSync(local)) return pathToFileURL(local);
  const built = path.resolve(here, "../../dist/adapters/module-worker.js");
  if (existsSync(built)) return pathToFileURL(built);
  throw new Error("module-worker.js not found: run `npm run build` first");
}

/**
 * Module agent in a pool of worker threads. On timeout/cancellation the worker running that
 * request is terminated (hard stop, even for infinite loops) and replaced on the next request.
 */
export function workerModuleAdapter(file: string, exportName = "default"): AgentAdapter {
  const workerUrl = resolveWorkerUrl();
  const idle: Worker[] = [];
  const all = new Set<Worker>();
  let seq = 0;
  const spawnWorker = () => {
    const w = new Worker(workerUrl, { workerData: { file: path.resolve(file), exportName } });
    w.unref();
    all.add(w);
    w.once("exit", () => all.delete(w));
    return w;
  };
  const call = <T>(op: "execute" | "describe", request: unknown, signal?: AbortSignal): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const w = idle.pop() ?? spawnWorker();
      const id = ++seq;
      const cleanup = () => { w.off("message", onMsg); w.off("error", onErr); signal?.removeEventListener("abort", onAbort); };
      const onMsg = (m: { id: number; ok: boolean; value?: T; error?: string }) => {
        if (m.id !== id) return;
        cleanup();
        idle.push(w);
        m.ok ? resolve(m.value as T) : reject(new Error(m.error));
      };
      const onErr = (e: Error) => { cleanup(); void w.terminate(); reject(e); };
      const onAbort = () => { cleanup(); void w.terminate(); reject(new Error("Agent worker terminated (timeout or cancellation)")); };
      if (signal?.aborted) return onAbort();
      w.on("message", onMsg);
      w.once("error", onErr);
      signal?.addEventListener("abort", onAbort, { once: true });
      w.postMessage({ id, op, request });
    });
  return {
    async describe() {
      try { return await call<AgentInfo | undefined>("describe", undefined, AbortSignal.timeout(10_000)); } catch { return undefined; }
    },
    async execute(request, opts) {
      try {
        return await call<AgentResult>("execute", request, opts?.signal);
      } catch (e) {
        return { status: "error", error: { code: opts?.signal?.aborted ? "aborted" : "worker_error", message: (e as Error).message } };
      }
    },
    async close() {
      await Promise.all([...all].map((w) => w.terminate()));
      idle.length = 0;
    },
  };
}

/**
 * Docker-sandboxed agent with a warm container. The container is started once in setup() — so
 * its start-up time is reported separately as setup and never counted in per-case latency —
 * and each request runs via `docker exec`. On timeout the container is killed (hard stop) and a
 * fresh one is started for the next request. close() removes it.
 */
export function dockerExecAdapter(runArgs: string[], image: string, command: string[]): AgentAdapter {
  let name: string | undefined;
  let starting: Promise<void> | undefined;
  const start = () => (starting ??= (async () => {
    const n = `agencheck-${randomBytes(4).toString("hex")}`;
    const r = spawnSync("docker", ["run", "-d", "--name", n, ...runArgs, "--entrypoint", "tail", image, "-f", "/dev/null"], { encoding: "utf8" });
    if (r.status !== 0) { starting = undefined; throw new Error(`docker run failed: ${(r.stderr || r.error?.message || "").trim()}`); }
    name = n;
    cleanupOnExit.add(n);
  })());
  const kill = (sync = false) => {
    if (!name) return;
    const n = name;
    name = undefined;
    starting = undefined;
    if (sync) {
      // Blocking: the CLI may exit right after close(), which would kill a background `docker rm`.
      spawnSync("docker", ["rm", "-f", n], { stdio: "ignore" });
      cleanupOnExit.delete(n);
    } else {
      // Mid-run (timeout): don't block the event loop; stays registered for exit-time cleanup.
      spawn("docker", ["rm", "-f", n], { stdio: "ignore" }).unref();
    }
  };
  const exec = () => subprocessAdapter({ command: ["docker", "exec", "-i", name!, ...command] });
  return {
    async setup() {
      const t0 = performance.now();
      await start();
      return { setupMs: Math.round(performance.now() - t0) };
    },
    async describe() {
      try { await start(); } catch { return undefined; }
      return exec().describe?.();
    },
    async execute(request, opts) {
      try { await start(); } catch (e) { return { status: "error", error: { code: "sandbox_failed", message: (e as Error).message } }; }
      const onAbort = () => kill(); // `docker exec` clients can't stop the process inside; kill the container
      opts?.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        return await exec().execute(request, opts);
      } finally {
        opts?.signal?.removeEventListener("abort", onAbort);
      }
    },
    async close() { kill(true); },
  };
}

const cleanupOnExit = new Set<string>();
process.once("exit", () => {
  for (const n of cleanupOnExit) spawnSync("docker", ["rm", "-f", n], { stdio: "ignore" });
});
