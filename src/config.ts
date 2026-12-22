/**
 * Configuration of one XIQ-SE instance, as a single flat object.
 *
 * It comes either from environment variables (one instance) or from a profile,
 * which `profiles.ts` maps onto the same settings.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";

export type LogLevel = "debug" | "info" | "warn" | "error";

/**
 * Authentication settings as a *discriminated union*: the `kind` field tells
 * TypeScript which of the two shapes we have. After `if (auth.kind === "oauth")`
 * the compiler knows `auth.clientId` exists. (Python analogy: a tagged union
 * of two dataclasses, narrowed with `match auth: case OAuth(...)`.)
 */
export type AuthConfig =
  | { kind: "oauth"; clientId: string; clientSecret: string }
  | { kind: "basic"; username: string; password: string };

export interface TlsConfig {
  /** Verify the server certificate. Off by default (self-signed certs are the norm). */
  verify: boolean;
  /** PEM contents of a CA to trust (implies verify = true). */
  ca?: string;
  caPath?: string;
}

export interface Config {
  host: string;
  port: number;
  /** e.g. "https://xiqse.example.local:8443" */
  baseUrl: string;
  /** Short instance name shown in every tool result, so customers are never mixed up. */
  label: string;
  auth: AuthConfig;
  tls: TlsConfig;
  outputDir: string;
  auditLogPath: string;
  enableWrites: boolean;
  /** Lets the model prepare free-form mutations (docs/DESIGN.md §5). Needs `enableWrites`. */
  customMutations: boolean;
  readOnlyWorkflows: string[];
  logLevel: LogLevel;
  /** Timeout for a single HTTP request to XIQ-SE. */
  requestTimeoutMs: number;
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

/** Empty strings count as "not set" (MCP clients often pass `""` for unset fields). */
const optionalString = z
  .string()
  .trim()
  .transform((v) => (v === "" ? undefined : v))
  .optional();

/** Like `optionalString`, but keeps spaces: they may be part of a password. */
const optionalSecret = z
  .string()
  .transform((v) => (v === "" ? undefined : v))
  .optional();

const boolFlag = (defaultValue: boolean) =>
  optionalString.transform((v, ctx) => {
    if (v === undefined) return defaultValue;
    const lower = v.toLowerCase();
    if (["true", "1", "yes", "on"].includes(lower)) return true;
    if (["false", "0", "no", "off"].includes(lower)) return false;
    ctx.addIssue({ code: "custom", message: `expected true/false, got "${v}"` });
    return z.NEVER;
  });

/**
 * zod schema for the raw environment. `z.infer<typeof EnvSchema>` (below) derives
 * the TypeScript type from the schema, so the two can never drift apart —
 * similar to how a pydantic model is both the validator and the type.
 */
const EnvSchema = z.object({
  XIQSE_HOST: optionalString,
  XIQSE_PORT: optionalString
    .transform((v) => (v === undefined ? 8443 : Number(v)))
    .pipe(z.number().int().min(1).max(65535)),
  XIQSE_LABEL: optionalString,
  XIQSE_AUTH: optionalString.pipe(z.enum(["oauth", "basic"]).optional()),
  XIQSE_CLIENT_ID: optionalString,
  XIQSE_CLIENT_SECRET: optionalSecret,
  XIQSE_USERNAME: optionalString,
  XIQSE_PASSWORD: optionalSecret,
  XIQSE_TLS_VERIFY: boolFlag(false),
  XIQSE_CA_CERT: optionalString,
  XIQSE_OUTPUT_DIR: optionalString,
  XIQSE_AUDIT_LOG: optionalString,
  XIQSE_ENABLE_WRITES: boolFlag(false),
  XIQSE_CUSTOM_MUTATIONS: boolFlag(false),
  XIQSE_READONLY_WORKFLOWS: optionalString,
  XIQSE_LOG_LEVEL: optionalString.pipe(z.enum(["debug", "info", "warn", "error"]).default("info")),
  XIQSE_TIMEOUT_MS: optionalString
    .transform((v) => (v === undefined ? 30_000 : Number(v)))
    .pipe(z.number().int().min(1000)),
});

type Env = z.infer<typeof EnvSchema>;

/** Process-wide log level; the other settings belong to an instance. */
export function loadLogLevel(source: Record<string, string | undefined> = process.env): LogLevel {
  const parsed = EnvSchema.shape.XIQSE_LOG_LEVEL.safeParse(source.XIQSE_LOG_LEVEL);
  if (!parsed.success) throw new ConfigError("XIQSE_LOG_LEVEL must be debug, info, warn or error");
  return parsed.data;
}

/** Expand a leading `~` to the home directory and make the path absolute. */
export function expandPath(path: string): string {
  const expanded = path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path;
  return resolve(expanded);
}

/** Turn a label/host into something safe to put in a file name. */
function fileSafe(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "_");
}

function buildAuth(env: Env): AuthConfig {
  // Without XIQSE_AUTH the filled-in fields decide (the Claude Desktop form has no choice list).
  const kind = env.XIQSE_AUTH ?? (env.XIQSE_USERNAME && !env.XIQSE_CLIENT_ID ? "basic" : "oauth");
  if (kind === "basic") {
    if (!env.XIQSE_USERNAME || !env.XIQSE_PASSWORD) {
      throw new ConfigError("XIQSE_AUTH=basic requires XIQSE_USERNAME and XIQSE_PASSWORD");
    }
    return { kind: "basic", username: env.XIQSE_USERNAME, password: env.XIQSE_PASSWORD };
  }
  if (!env.XIQSE_CLIENT_ID || !env.XIQSE_CLIENT_SECRET) {
    throw new ConfigError(
      "OAuth requires XIQSE_CLIENT_ID and XIQSE_CLIENT_SECRET " +
        "(create a client in XIQ-SE: Administration -> Client API Access), " +
        "or set XIQSE_AUTH=basic with XIQSE_USERNAME / XIQSE_PASSWORD",
    );
  }
  return { kind: "oauth", clientId: env.XIQSE_CLIENT_ID, clientSecret: env.XIQSE_CLIENT_SECRET };
}

function buildTls(env: Env): TlsConfig {
  if (!env.XIQSE_CA_CERT) return { verify: env.XIQSE_TLS_VERIFY };
  const caPath = expandPath(env.XIQSE_CA_CERT);
  try {
    return { verify: true, ca: readFileSync(caPath, "utf8"), caPath };
  } catch (err) {
    throw new ConfigError(`Cannot read XIQSE_CA_CERT ${caPath}: ${(err as Error).message}`);
  }
}

/**
 * Parse and validate configuration. Throws `ConfigError` with a readable message.
 * `source` defaults to `process.env`; tests pass a plain object instead.
 */
export function loadConfig(source: Record<string, string | undefined> = process.env): Config {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(env)"}: ${i.message}`)
      .join("; ");
    throw new ConfigError(`Invalid configuration: ${problems}`);
  }
  const env = parsed.data;

  const host = env.XIQSE_HOST;
  if (!host) throw new ConfigError("XIQSE_HOST is required (hostname or IP of XIQ-SE)");
  // `@`, `?` and `#` would change which server the URL points to.
  if (/[/\\@?#\s]/.test(host)) {
    throw new ConfigError(
      `XIQSE_HOST must be a hostname or IP without scheme or path, got "${host}"`,
    );
  }
  // An IPv6 literal must be wrapped in [] inside a URL.
  const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const label = env.XIQSE_LABEL ?? host;

  const outputDir = expandPath(
    env.XIQSE_OUTPUT_DIR ?? join(homedir(), "xiq-se-mcp", fileSafe(label)),
  );
  const auditLogPath = expandPath(
    env.XIQSE_AUDIT_LOG ?? join(homedir(), ".xiq-se-mcp", `audit-${fileSafe(label)}.jsonl`),
  );

  return {
    host,
    port: env.XIQSE_PORT,
    baseUrl: `https://${urlHost}:${env.XIQSE_PORT}`,
    label,
    auth: buildAuth(env),
    tls: buildTls(env),
    outputDir,
    auditLogPath,
    enableWrites: env.XIQSE_ENABLE_WRITES,
    customMutations: env.XIQSE_ENABLE_WRITES && env.XIQSE_CUSTOM_MUTATIONS,
    readOnlyWorkflows: (env.XIQSE_READONLY_WORKFLOWS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s !== ""),
    logLevel: env.XIQSE_LOG_LEVEL,
    requestTimeoutMs: env.XIQSE_TIMEOUT_MS,
  };
}
