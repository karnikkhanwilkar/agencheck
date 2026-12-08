// Copies the repo README and LICENSE into the npm package so npmjs.com shows the full docs.
import { copyFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
const here = path.dirname(fileURLToPath(import.meta.url));
for (const f of ["README.md", "LICENSE"]) copyFileSync(path.resolve(here, "../../..", f), path.resolve(here, "..", f));
