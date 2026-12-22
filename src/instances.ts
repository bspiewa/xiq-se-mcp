/**
 * All XIQ-SE instances this server can talk to. Each has its own client, token,
 * audit log and TLS settings; nothing is shared between them.
 */
import { JsonlAuditLog, type AuditLog } from "./audit.js";
import type { Config } from "./config.js";
import type { Logger } from "./logger.js";
import { createAuthProvider } from "./nbi/auth.js";
import { NbiClient } from "./nbi/client.js";
import { createDispatcher, type HttpOptions } from "./nbi/http.js";
import type { Profile } from "./profiles.js";
import type { ToolContext } from "./tools/context.js";

/** What is known about an instance without reading its secret or connecting. */
export type InstanceInfo = Pick<Profile, "host" | "port" | "auth" | "enableWrites"> & {
  customMutations?: boolean;
};

export interface InstanceSource extends InstanceInfo {
  /** Called on first use, so one broken profile does not affect the others. */
  loadConfig(): Promise<Config>;
  /**
   * Asked before every change, so that switching a profile back to read-only
   * works without a restart. Absent: the startup value of `enableWrites` holds.
   */
  stillWritable?(): boolean;
  /** The same for custom mutations. */
  stillCustomMutations?(): boolean;
}

export interface InstanceDeps {
  logger: Logger;
  /** Overrides for tests. */
  http?: HttpOptions;
  audit?: AuditLog;
}

export function createContext(config: Config, { logger, http, audit }: InstanceDeps): ToolContext {
  if (!config.tls.verify) {
    logger.warn(
      `[${config.label}] TLS certificate verification is DISABLED. Configure a CA certificate to verify XIQ-SE.`,
    );
  }
  if (config.enableWrites) logger.warn(`[${config.label}] Writes are ENABLED.`);

  const shared = {
    baseUrl: config.baseUrl,
    label: config.label,
    http: http ?? {
      dispatcher: createDispatcher(config.tls),
      timeoutMs: config.requestTimeoutMs,
    },
    audit: audit ?? new JsonlAuditLog(config.auditLogPath, logger),
    logger,
  };
  const auth = createAuthProvider(config.auth, shared);
  return { config, auth, logger, client: new NbiClient({ ...shared, auth }) };
}

export class Instances {
  private readonly contexts = new Map<string, Promise<ToolContext>>();

  constructor(
    private readonly sources: ReadonlyMap<string, InstanceSource>,
    private readonly deps: InstanceDeps,
  ) {}

  names(): string[] {
    return [...this.sources.keys()];
  }

  list(): ({ name: string } & InstanceInfo)[] {
    return [...this.sources].map(([name, { host, port, auth, enableWrites, customMutations }]) => ({
      name,
      host,
      port,
      auth,
      enableWrites,
      customMutations: customMutations ?? false,
    }));
  }

  /** Writes must be enabled at startup *and* still now. Any doubt means no. */
  writesEnabled(name: string): boolean {
    const source = this.sources.get(name);
    if (!source?.enableWrites) return false;
    try {
      return source.stillWritable?.() ?? true;
    } catch {
      return false;
    }
  }

  /** Free-form mutations need writes *and* their own switch, at startup and still now. */
  customMutationsEnabled(name: string): boolean {
    const source = this.sources.get(name);
    if (!source?.customMutations || !this.writesEnabled(name)) return false;
    try {
      return source.stillCustomMutations?.() ?? true;
    } catch {
      return false;
    }
  }

  /** The context of one instance, created on first use and then reused. */
  get(name: string): Promise<ToolContext> {
    const existing = this.contexts.get(name);
    if (existing) return existing;

    const source = this.sources.get(name);
    if (!source) return Promise.reject(new Error(`Unknown profile "${name}"`));

    const created = source.loadConfig().then((config) => createContext(config, this.deps));
    this.contexts.set(name, created);
    // Forget a failure (e.g. a locked keychain), so the next call tries again.
    created.catch(() => this.contexts.delete(name));
    return created;
  }
}
