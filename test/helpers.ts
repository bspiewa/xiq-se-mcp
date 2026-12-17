import { MockAgent } from "undici";
import type { AuditEntry, AuditLog } from "../src/audit.js";
import type { Logger } from "../src/logger.js";
import type { HttpOptions } from "../src/nbi/http.js";
import type { SecretStore } from "../src/secrets.js";

export const BASE_URL = "https://xiqse.test:8443";

/** Audit log that keeps entries in memory. */
export class MemoryAuditLog implements AuditLog {
  readonly entries: AuditEntry[] = [];
  async record(entry: AuditEntry): Promise<void> {
    this.entries.push(entry);
  }
}

export const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

/** Unsigned JWT with the given claims (enough for our decoder). */
export function makeJwt(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "none", typ: "JWT" })}.${part(claims)}.sig`;
}

/** HTTP options backed by an undici MockAgent that refuses real network access. */
export function mockHttp(): { agent: MockAgent; http: HttpOptions } {
  const agent = new MockAgent();
  agent.disableNetConnect();
  return { agent, http: { dispatcher: agent, timeoutMs: 5000 } };
}

/** Read a request header (case-insensitive) inside a MockAgent reply callback. */
export function headerOf(req: { headers?: unknown }, name: string): string | undefined {
  const headers = req.headers;
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  if (Array.isArray(headers)) {
    for (let i = 0; i < headers.length; i += 2) {
      if (String(headers[i]).toLowerCase() === name.toLowerCase()) return String(headers[i + 1]);
    }
    return undefined;
  }
  if (headers && typeof headers === "object") {
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === name.toLowerCase()) return String(value);
    }
  }
  return undefined;
}

/** Secret store that keeps secrets in memory. */
export class MemorySecretStore implements SecretStore {
  readonly values = new Map<string, string>();
  async get(profile: string): Promise<string | undefined> {
    return this.values.get(profile);
  }
  async set(profile: string, secret: string): Promise<void> {
    this.values.set(profile, secret);
  }
  async delete(profile: string): Promise<void> {
    this.values.delete(profile);
  }
}
