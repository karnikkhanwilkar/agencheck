/**
 * Worker-thread host for module agents. Runs inside a worker_threads Worker so a hung or
 * runaway agent (even an infinite loop) can be stopped with worker.terminate().
 */
import { parentPort, workerData } from "node:worker_threads";
import { moduleAdapter } from "./adapters.js";

const { file, exportName } = workerData as { file: string; exportName?: string };
const adapterPromise = moduleAdapter(file, exportName);

parentPort!.on("message", async (msg: { id: number; op: "execute" | "describe"; request?: unknown }) => {
  try {
    const adapter = await adapterPromise;
    const value = msg.op === "describe" ? await adapter.describe?.() : await adapter.execute(msg.request as never);
    // JSON round-trip: results must cross the thread boundary as plain data.
    parentPort!.postMessage({ id: msg.id, ok: true, value: value === undefined ? undefined : JSON.parse(JSON.stringify(value)) });
  } catch (e) {
    parentPort!.postMessage({ id: msg.id, ok: false, error: e instanceof Error ? e.message : String(e) });
  }
});
