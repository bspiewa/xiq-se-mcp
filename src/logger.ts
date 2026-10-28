/**
 * Minimal logger that writes to **stderr**.
 *
 * With the stdio transport, stdout carries MCP protocol messages, so anything
 * else printed there would corrupt the stream. Claude Desktop shows stderr in
 * its MCP log files.
 */
import type { LogLevel } from "./config.js";

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

/** Field names whose values must never reach a log. */
const SECRET_KEY = /secret|password|token|authorization|cookie/i;

/** Replace secret-looking fields with "[redacted]" (shallow; log flat objects). */
export function redact(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [
      key,
      SECRET_KEY.test(key) ? "[redacted]" : value,
    ]),
  );
}

export function createLogger(
  level: LogLevel,
  write: (line: string) => void = (line) => process.stderr.write(line + "\n"),
): Logger {
  const log = (msgLevel: LogLevel, message: string, fields?: Record<string, unknown>) => {
    if (ORDER[msgLevel] < ORDER[level]) return;
    const extra = fields ? " " + JSON.stringify(redact(fields)) : "";
    write(`[xiq-se-mcp] ${msgLevel.toUpperCase()} ${message}${extra}`);
  };
  return {
    debug: (m, f) => log("debug", m, f),
    info: (m, f) => log("info", m, f),
    warn: (m, f) => log("warn", m, f),
    error: (m, f) => log("error", m, f),
  };
}
