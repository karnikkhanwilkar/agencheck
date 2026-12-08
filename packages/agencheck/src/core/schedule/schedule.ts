import type { LoadedConfig } from "../config.js";
import { runFromConfig, store } from "../operations.js";
import { compareRuns, type Comparison } from "../compare/compare.js";
import type { RunReport } from "../runner/types.js";
import { postWebhook } from "../monitor/monitor.js";

/** "90s", "15m", "2h", "1d" → milliseconds. */
export function parseInterval(s: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/.exec(s.trim());
  if (!m) throw new Error(`Invalid interval "${s}" (use e.g. 30s, 15m, 1h, 1d)`);
  return Number(m[1]) * { ms: 1, s: 1e3, m: 6e4, h: 3.6e6, d: 8.64e7 }[m[2] as "ms"];
}

export interface Schedule {
  agent: string;
  dataset: string;
  every: string;
  metrics?: string[];
  webhook?: string;
  tolerance?: number;
}

export interface ScheduledRunResult {
  report: RunReport;
  comparison?: Comparison;
}

/** Previous stored run of the same agent on the same dataset (not just the globally previous run). */
export async function previousRunFor(cfg: LoadedConfig, agentId: string, datasetId: string, beforeRunId: string): Promise<RunReport | undefined> {
  const st = store(cfg);
  const runs = (await st.list()).filter((r) => r.runId < beforeRunId).reverse();
  for (const r of runs) {
    const rep = await st.load(r.file);
    if (rep.agent.id === agentId && rep.dataset.id === datasetId) return rep;
  }
  return undefined;
}

export async function runScheduledOnce(cfg: LoadedConfig, s: Schedule): Promise<ScheduledRunResult> {
  const { report } = await runFromConfig(cfg, { agentId: s.agent, dataset: s.dataset, metrics: s.metrics });
  const prev = await previousRunFor(cfg, s.agent, report.dataset.id, report.runId);
  const comparison = prev ? compareRuns(prev, report, s.tolerance ?? 0) : undefined;
  if (s.webhook && (comparison?.regressed || report.summary.failed || report.summary.errored))
    await postWebhook(s.webhook, { event: comparison?.regressed ? "regression" : "failures", agent: s.agent, dataset: s.dataset, runId: report.runId, summary: report.summary, comparison });
  return { report, comparison };
}

/**
 * Runs each schedule on its interval until `signal` aborts (or `maxRuns` per schedule is reached).
 * This is an in-process scheduler for a long-running host; for CI use a cron-triggered workflow instead.
 */
export async function runSchedules(cfg: LoadedConfig, schedules: Schedule[], opts: { signal?: AbortSignal; maxRuns?: number; onRun?: (s: Schedule, r: ScheduledRunResult) => void; onError?: (s: Schedule, e: Error) => void } = {}): Promise<void> {
  await Promise.all(schedules.map(async (s) => {
    const every = parseInterval(s.every);
    for (let n = 0; !opts.signal?.aborted && (opts.maxRuns === undefined || n < opts.maxRuns); n++) {
      try {
        opts.onRun?.(s, await runScheduledOnce(cfg, s));
      } catch (e) {
        opts.onError?.(s, e as Error);
      }
      if (opts.maxRuns !== undefined && n + 1 >= opts.maxRuns) break;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, every);
        opts.signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
      });
    }
  }));
}
