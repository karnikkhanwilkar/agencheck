// Copies the language-neutral JSON Schemas from packages/protocol into the npm package.
import { cpSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, "../../protocol/schemas");
const dest = path.resolve(here, "../schemas");
mkdirSync(dest, { recursive: true });
cpSync(src, dest, { recursive: true });
