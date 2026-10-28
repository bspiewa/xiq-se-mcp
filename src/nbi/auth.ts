/**
 * Authentication against the XIQ-SE NBI.
 *
 * - OAuth2 client credentials (default): exchange clientId/secret for a JWT,
 *   cache it and renew at ~90% of its lifetime.
 * - HTTP Basic: send user/password with every request.
 *
 * Both implement `AuthProvider`, so the GraphQL client does not care which one
 * it got. (Python analogy: an abstract base class / `Protocol` with two
 * implementations.)
 */
import type { AuthConfig } from "../config.js";
import type { AuditLog } from "../audit.js";
import type { Logger } from "../logger.js";
import { NbiError, snippet } from "./errors.js";
import { httpRequest, type HttpOptions } from "./http.js";

export interface AuthInfo {
  kind: "oauth" | "basic";
  /** Roles from the token's `roles` claim (OAuth only, after the first token). */
  roles?: string[];
  /** When the current token expires (ISO 8601, OAuth only). */
  tokenExpiresAt?: string;
}

export interface AuthProvider {
  /** Value for the `Authorization` header; fetches/renews a token if needed. */
  authorizationHeader(): Promise<string>;
  /** Forget the cached token (called after a 401) so the next call gets a new one. */
  invalidate(): void;
  info(): AuthInfo;
}

function basicHeader(user: string, password: string): string {
  return "Basic " + Buffer.from(`${user}:${password}`, "utf8").toString("base64");
}

export class BasicAuth implements AuthProvider {
  private readonly header: string;

  constructor(username: string, password: string) {
    this.header = basicHeader(username, password);
  }

  async authorizationHeader(): Promise<string> {
    return this.header;
  }

  invalidate(): void {
    // Nothing cached; a 401 means the credentials are wrong.
  }

  info(): AuthInfo {
    return { kind: "basic" };
  }
}

interface JwtClaims {
  exp?: number;
  iat?: number;
  roles?: unknown;
}

/**
 * Read the claims of a JWT **without verifying it** — fine here, because we
 * only use them to schedule renewal and to show roles; XIQ-SE verifies the token.
 */
export function decodeJwtClaims(token: string): JwtClaims {
  const payload = token.split(".")[1];
  if (!payload) return {};
  try {
    const json: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return typeof json === "object" && json !== null ? (json as JwtClaims) : {};
  } catch {
    return {};
  }
}

function toRoles(value: unknown): string[] | undefined {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === "string") return value.split(/[\s,]+/).filter(Boolean);
  return undefined;
}

interface CachedToken {
  accessToken: string;
  /** Local clock time (ms) after which we fetch a new token. */
  renewAt: number;
  expiresAt: number;
  roles?: string[];
}

/** Used when the token response says nothing about its lifetime. */
const DEFAULT_LIFETIME_MS = 5 * 60_000;
const RENEW_FRACTION = 0.9;

export interface OAuthOptions {
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  label: string;
  http: HttpOptions;
  audit: AuditLog;
  logger: Logger;
  /** Injectable clock for tests. */
  now?: () => number;
}

export class OAuthClientCredentials implements AuthProvider {
  private token: CachedToken | undefined;
  /** A token request in progress, shared by concurrent callers. */
  private pending: Promise<CachedToken> | undefined;
  private readonly now: () => number;

  constructor(private readonly options: OAuthOptions) {
    this.now = options.now ?? Date.now;
  }

  async authorizationHeader(): Promise<string> {
    if (!this.token || this.now() >= this.token.renewAt) {
      // `??=` assigns only if `pending` is undefined, so parallel calls reuse one request.
      this.pending ??= this.fetchToken().finally(() => {
        this.pending = undefined;
      });
      this.token = await this.pending;
    }
    return `Bearer ${this.token.accessToken}`;
  }

  invalidate(): void {
    this.token = undefined;
  }

  info(): AuthInfo {
    return {
      kind: "oauth",
      ...(this.token?.roles ? { roles: this.token.roles } : {}),
      ...(this.token ? { tokenExpiresAt: new Date(this.token.expiresAt).toISOString() } : {}),
    };
  }

  private async fetchToken(): Promise<CachedToken> {
    const { baseUrl, clientId, clientSecret, label, http, audit, logger } = this.options;
    const startedAt = this.now();
    const ts = new Date(startedAt).toISOString();
    let httpStatus: number | undefined;

    try {
      const response = await httpRequest(
        `${baseUrl}/oauth/token/access-token?grant_type=client_credentials`,
        {
          method: "POST",
          headers: {
            Authorization: basicHeader(clientId, clientSecret),
            Accept: "application/json",
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: "grant_type=client_credentials",
        },
        http,
      );
      httpStatus = response.status;
      const text = await response.text();

      if (response.status === 401 || response.status === 403) {
        throw new NbiError("auth", `XIQ-SE rejected the OAuth client (HTTP ${response.status})`, {
          httpStatus,
          hint: "Check XIQSE_CLIENT_ID / XIQSE_CLIENT_SECRET in Administration -> Client API Access.",
        });
      }
      if (!response.ok) {
        throw new NbiError(
          "auth",
          `Token request failed: HTTP ${response.status} ${snippet(text)}`,
          {
            httpStatus,
          },
        );
      }

      let body: { access_token?: unknown; expires_in?: unknown };
      try {
        body = JSON.parse(text) as typeof body;
      } catch {
        throw new NbiError("protocol", `Token response is not JSON: ${snippet(text)}`, {
          httpStatus,
        });
      }
      if (typeof body.access_token !== "string" || body.access_token === "") {
        throw new NbiError("protocol", "Token response has no access_token", { httpStatus });
      }

      const token = this.buildCachedToken(body.access_token, body.expires_in, startedAt);
      logger.debug("Obtained NBI access token", {
        expiresAt: new Date(token.expiresAt).toISOString(),
      });
      await audit.record({
        ts,
        instance: label,
        kind: "auth",
        status: "ok",
        httpStatus,
        durationMs: this.now() - startedAt,
      });
      return token;
    } catch (err) {
      const error =
        err instanceof NbiError ? err : new NbiError("auth", String(err), { cause: err });
      await audit.record({
        ts,
        instance: label,
        kind: "auth",
        status:
          error.kind === "network" || error.kind === "timeout" ? "network_error" : "auth_error",
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        durationMs: this.now() - startedAt,
        error: error.message,
      });
      throw error;
    }
  }

  private buildCachedToken(
    accessToken: string,
    expiresIn: unknown,
    fetchedAt: number,
  ): CachedToken {
    const claims = decodeJwtClaims(accessToken);
    // Lifetime is computed from the server's own exp - iat (or expires_in) and then
    // applied to *our* clock, so clock skew between laptop and server does not matter.
    let lifetimeMs: number;
    if (typeof claims.exp === "number" && typeof claims.iat === "number") {
      lifetimeMs = (claims.exp - claims.iat) * 1000;
    } else if (typeof expiresIn === "number") {
      lifetimeMs = expiresIn * 1000;
    } else if (typeof claims.exp === "number") {
      lifetimeMs = claims.exp * 1000 - fetchedAt;
    } else {
      lifetimeMs = DEFAULT_LIFETIME_MS;
    }
    if (!(lifetimeMs > 0)) lifetimeMs = DEFAULT_LIFETIME_MS;

    const roles = toRoles(claims.roles);
    return {
      accessToken,
      renewAt: fetchedAt + lifetimeMs * RENEW_FRACTION,
      expiresAt: fetchedAt + lifetimeMs,
      ...(roles ? { roles } : {}),
    };
  }
}

export function createAuthProvider(
  auth: AuthConfig,
  deps: Omit<OAuthOptions, "clientId" | "clientSecret">,
): AuthProvider {
  // `switch` on the discriminant narrows `auth` to one variant per branch.
  switch (auth.kind) {
    case "basic":
      return new BasicAuth(auth.username, auth.password);
    case "oauth":
      return new OAuthClientCredentials({
        ...deps,
        clientId: auth.clientId,
        clientSecret: auth.clientSecret,
      });
  }
}
