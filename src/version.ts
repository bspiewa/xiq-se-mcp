import { readFileSync } from "node:fs";

/**
 * Version from package.json. Read at runtime via a URL relative to this module,
 * which works both from `src/` (tsx) and from `dist/` (built), since both sit
 * one level below package.json.
 */
export const VERSION: string = (
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    version: string;
  }
).version;
