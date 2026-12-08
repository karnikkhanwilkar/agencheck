import { mkdir, readFile, readdir, writeFile, rename } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import type { RunReport } from "../runner/types.js";

/** Local-first run storage: <outputDir>/runs/<runId>.json. No telemetry, nothing leaves the machine. */
export class RunStore {
  constructor(readonly dir: string) {}

  private get runsDir() {
    return path.join(this.dir, "runs");
  }

  async save(report: RunReport): Promise<string> {
    await mkdir(this.runsDir, { recursive: true });
    const file = path.join(this.runsDir, `${report.runId}.json`);
    const tmp = `${file}.tmp`;
    await writeFile(tmp, JSON.stringify(report, null, 2), "utf8");
    await rename(tmp, file); // atomic: an interrupted write never corrupts a stored run
    return file;
  }

  async list(): Promise<Array<{ runId: string; file: string }>> {
    if (!existsSync(this.runsDir)) return [];
    return (await readdir(this.runsDir))
      .filter((f) => f.endsWith(".json"))
      .sort()
      .map((f) => ({ runId: f.replace(/\.json$/, ""), file: path.join(this.runsDir, f) }));
  }

  async load(runIdOrFile: string): Promise<RunReport> {
    let file = runIdOrFile;
    if (runIdOrFile === "latest" || runIdOrFile === "previous") {
      const runs = await this.list();
      const pick = runs[runs.length - (runIdOrFile === "latest" ? 1 : 2)];
      if (!pick) throw new Error(`No ${runIdOrFile} run found in ${this.runsDir}`);
      file = pick.file;
    } else if (!runIdOrFile.endsWith(".json")) file = path.join(this.runsDir, `${runIdOrFile}.json`);
    if (!existsSync(file)) throw new Error(`Run not found: ${runIdOrFile}`);
    return JSON.parse(await readFile(file, "utf8")) as RunReport;
  }
}
