/**
 * Append-only audit log of every NBI call, one JSON object per line (JSONL).
 *
 * Records what was asked and how it ended — never credentials or tokens.
 * A failing audit write is reported to stderr but does not fail the NBI call.
 */
import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { Logger } from "./logger.js";

export type AuditStatus = "ok" | "graphql_error" | "http_error" | "auth_error" | "network_error";

export interface AuditEntry {
  /** ISO 8601 timestamp of the request start. */
  ts: string;
  instance: string;
  /** "query" | "mutation" | "auth" | "schema" */
  kind: string;
  operationName?: string;
  /** GraphQL document text (for kind query/mutation). */
  query?: string;
  variables?: Record<string, unknown>;
  status: AuditStatus;
  httpStatus?: number;
  durationMs: number;
  error?: string;
}

export interface AuditLog {
  record(entry: AuditEntry): Promise<void>;
}

export class JsonlAuditLog implements AuditLog {
  private dirReady: Promise<unknown> | undefined;
  private warned = false;

  constructor(
    private readonly path: string,
    private readonly logger: Logger,
  ) {}

  async record(entry: AuditEntry): Promise<void> {
    try {
      // Create the directory once, lazily (owner-only permissions).
      this.dirReady ??= mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      await this.dirReady;
      await appendFile(this.path, JSON.stringify(entry) + "\n", { encoding: "utf8", mode: 0o600 });
    } catch (err) {
      this.dirReady = undefined;
      if (!this.warned) {
        this.warned = true;
        this.logger.error(`Cannot write audit log ${this.path}: ${(err as Error).message}`);
      }
    }
  }
}
