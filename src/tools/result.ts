/** Helpers that build MCP tool results in one consistent shape. */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { NbiError } from "../nbi/errors.js";

/** Successful result: short text for the model + machine-readable `structuredContent`. */
export function ok(text: string, structured: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text }], structuredContent: structured };
}

/**
 * Error result. Tool errors are returned (with `isError: true`), not thrown,
 * so the model sees the message and the hint and can react to them.
 */
export function fail(label: string, err: unknown): CallToolResult {
  const message =
    err instanceof NbiError
      ? err.toUserMessage()
      : err instanceof Error
        ? err.message
        : String(err);
  return { content: [{ type: "text", text: `[${label}] ${message}` }], isError: true };
}
