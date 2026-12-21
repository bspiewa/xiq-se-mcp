import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { JsonlAuditLog } from "../src/audit.js";
import { createLogger, redact } from "../src/logger.js";
import { silentLogger } from "./helpers.js";

describe("JsonlAuditLog", () => {
  it("appends one JSON object per line, creating the directory", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "xiqse-")), "nested", "audit.jsonl");
    const log = new JsonlAuditLog(path, silentLogger);
    const base = { ts: "2026-01-01T00:00:00.000Z", instance: "lab", kind: "query", durationMs: 1 };
    await log.record({ ...base, status: "ok" });
    await log.record({ ...base, status: "graphql_error", error: "boom" });

    const lines = readFileSync(path, "utf8").trimEnd().split("\n");
    expect(lines.map((l) => JSON.parse(l))).toEqual([
      { ...base, status: "ok" },
      { ...base, status: "graphql_error", error: "boom" },
    ]);
  });

  it("does not throw when the log cannot be written", async () => {
    const errors: string[] = [];
    const logger = { ...silentLogger, error: (m: string) => void errors.push(m) };
    // A regular file cannot be a parent directory, on any platform.
    const file = join(mkdtempSync(join(tmpdir(), "xiqse-")), "file");
    writeFileSync(file, "");
    const log = new JsonlAuditLog(join(file, "audit.jsonl"), logger);
    await log.record({ ts: "", instance: "lab", kind: "query", status: "ok", durationMs: 0 });
    await log.record({ ts: "", instance: "lab", kind: "query", status: "ok", durationMs: 0 });
    expect(errors).toHaveLength(1); // warned once
  });
});

describe("logger", () => {
  it("redacts secret fields and respects the level", () => {
    const lines: string[] = [];
    const logger = createLogger("info", (l) => lines.push(l));
    logger.debug("hidden");
    logger.info("hello", { clientSecret: "s", accessToken: "t", host: "h" });
    expect(lines).toEqual([
      '[xiq-se-mcp] INFO hello {"clientSecret":"[redacted]","accessToken":"[redacted]","host":"h"}',
    ]);
    expect(redact({ Authorization: "Bearer x" })).toEqual({ Authorization: "[redacted]" });
  });
});
