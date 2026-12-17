/**
 * GraphQL client for the XIQ-SE Northbound Interface (`POST /nbi/graphql`).
 *
 * Values always travel as GraphQL *variables*, never spliced into the query text.
 * Every call is written to the audit log.
 */
import type { AuditLog, AuditStatus } from "../audit.js";
import { redact, type Logger } from "../logger.js";
import type { AuthProvider } from "./auth.js";
import { NbiError, snippet } from "./errors.js";
import { httpRequest, type HttpOptions } from "./http.js";

export type Variables = Record<string, unknown>;

interface GraphQLErrorItem {
  message?: unknown;
  path?: unknown;
}

interface GraphQLResponse {
  data?: unknown;
  errors?: GraphQLErrorItem[];
}

export interface NbiClientOptions {
  baseUrl: string;
  label: string;
  auth: AuthProvider;
  http: HttpOptions;
  audit: AuditLog;
  logger: Logger;
}

/** "query" | "mutation" | "subscription" — from the first keyword of the document. */
export function operationKind(document: string): "query" | "mutation" | "subscription" {
  const withoutComments = document.replace(/#[^\n]*/g, "");
  const match = /^\s*(query|mutation|subscription)\b/.exec(withoutComments);
  return (match?.[1] as "mutation" | "subscription" | undefined) ?? "query";
}

function auditStatus(err: NbiError): AuditStatus {
  switch (err.kind) {
    case "graphql":
    case "mutation":
      return "graphql_error";
    case "auth":
      return "auth_error";
    case "network":
    case "timeout":
      return "network_error";
    default:
      return "http_error";
  }
}

export class NbiClient {
  constructor(private readonly options: NbiClientOptions) {}

  get label(): string {
    return this.options.label;
  }

  get baseUrl(): string {
    return this.options.baseUrl;
  }

  /**
   * Run a GraphQL document and return its `data`.
   *
   * `<T>` is a *generic type parameter*: the caller states the shape it expects,
   * e.g. `client.query<{ network: { devices: Device[] } }>(...)`. It is not
   * checked at runtime (like `typing.cast` in Python) — validate with zod where
   * the shape matters.
   */
  async query<T = unknown>(
    document: string,
    variables: Variables = {},
    operationName?: string,
  ): Promise<T> {
    const { label, audit } = this.options;
    const startedAt = Date.now();
    const kind = operationKind(document);
    let httpStatus: number | undefined;

    try {
      const result = await this.post(document, variables, operationName);
      httpStatus = result.httpStatus;
      await audit.record({
        ts: new Date(startedAt).toISOString(),
        instance: label,
        kind,
        ...(operationName ? { operationName } : {}),
        query: document,
        variables: redact(variables),
        status: "ok",
        httpStatus,
        durationMs: Date.now() - startedAt,
      });
      return result.data as T;
    } catch (err) {
      const error =
        err instanceof NbiError ? err : new NbiError("protocol", String(err), { cause: err });
      await audit.record({
        ts: new Date(startedAt).toISOString(),
        instance: label,
        kind,
        ...(operationName ? { operationName } : {}),
        query: document,
        variables: redact(variables),
        status: auditStatus(error),
        ...(error.details.httpStatus !== undefined ? { httpStatus: error.details.httpStatus } : {}),
        durationMs: Date.now() - startedAt,
        error: error.message,
      });
      throw error;
    }
  }

  /** Cheapest possible round trip: authenticates and runs `{ __typename }`. */
  async ping(): Promise<{ latencyMs: number }> {
    const startedAt = Date.now();
    await this.query<{ __typename: string }>("query Ping { __typename }", {}, "Ping");
    return { latencyMs: Date.now() - startedAt };
  }

  /** Download the GraphQL schema in SDL form (`GET /nbi/graphql/schema.idl`). */
  async fetchSchema(): Promise<string> {
    const { baseUrl, label, auth, http, audit } = this.options;
    const startedAt = Date.now();
    const get = async () =>
      httpRequest(
        `${baseUrl}/nbi/graphql/schema.idl`,
        { method: "GET", headers: { Authorization: await auth.authorizationHeader() } },
        http,
      );
    const record = (status: AuditStatus, extra: { httpStatus?: number; error?: string } = {}) =>
      audit.record({
        ts: new Date(startedAt).toISOString(),
        instance: label,
        kind: "schema",
        status,
        durationMs: Date.now() - startedAt,
        ...extra,
      });

    let response;
    let text;
    try {
      response = await get();
      if (response.status === 401) {
        auth.invalidate();
        response = await get();
      }
      text = await response.text();
    } catch (err) {
      const error = err instanceof NbiError ? err : new NbiError("protocol", String(err));
      await record(auditStatus(error), { error: error.message });
      throw error;
    }
    if (!response.ok) {
      await record("http_error", { httpStatus: response.status, error: snippet(text) });
      throw new NbiError("http", `Schema download failed: HTTP ${response.status}`, {
        httpStatus: response.status,
      });
    }
    await record("ok", { httpStatus: response.status });
    return text;
  }

  private async post(
    document: string,
    variables: Variables,
    operationName: string | undefined,
    isRetry = false,
  ): Promise<{ data: unknown; httpStatus: number }> {
    const { baseUrl, auth, http, logger } = this.options;

    const response = await httpRequest(
      `${baseUrl}/nbi/graphql`,
      {
        method: "POST",
        headers: {
          Authorization: await auth.authorizationHeader(),
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ query: document, variables, operationName }),
      },
      http,
    );
    const text = await response.text();

    if (response.status === 401) {
      if (!isRetry) {
        // Token may have been revoked or expired early: get a new one and retry once.
        logger.debug("NBI returned 401, renewing credentials and retrying once");
        auth.invalidate();
        return this.post(document, variables, operationName, true);
      }
      throw new NbiError("auth", "XIQ-SE rejected the credentials (HTTP 401)", {
        httpStatus: 401,
        hint: "Check the client / user credentials and that the account is enabled.",
      });
    }
    if (response.status === 403) {
      throw new NbiError("auth", "Access denied by XIQ-SE (HTTP 403)", {
        httpStatus: 403,
        hint: 'The account needs the "Northbound API -> Northbound Interface" capability (plus Policy / Access Control capabilities for those areas).',
      });
    }
    if (!response.ok) {
      throw new NbiError("http", `XIQ-SE returned HTTP ${response.status}: ${snippet(text)}`, {
        httpStatus: response.status,
      });
    }

    let body: GraphQLResponse;
    try {
      body = JSON.parse(text) as GraphQLResponse;
    } catch {
      throw new NbiError("protocol", `NBI response is not JSON: ${snippet(text)}`, {
        httpStatus: response.status,
      });
    }

    // GraphQL reports errors with HTTP 200 and an `errors` array.
    if (Array.isArray(body.errors) && body.errors.length > 0) {
      const messages = body.errors
        .slice(0, 5)
        .map((e) => {
          const path = Array.isArray(e.path) ? ` (at ${e.path.join(".")})` : "";
          return `${typeof e.message === "string" ? e.message : "unknown error"}${path}`;
        })
        .join("; ");
      const more = body.errors.length > 5 ? ` (+${body.errors.length - 5} more)` : "";
      throw new NbiError("graphql", `NBI error: ${snippet(messages, 1000)}${more}`, {
        httpStatus: response.status,
      });
    }
    if (body.data === undefined || body.data === null) {
      throw new NbiError("protocol", "NBI response has no data", { httpStatus: response.status });
    }
    return { data: body.data, httpStatus: response.status };
  }
}

/** Shape returned by most XIQ-SE NBI mutations. */
export interface MutationResult {
  status?: string;
  message?: string;
}

/** Throw unless a mutation result reports `status: SUCCESS`. */
export function assertMutationSuccess(result: MutationResult | null | undefined, what: string) {
  if (!result || result.status !== "SUCCESS") {
    const status = result?.status ?? "no result";
    const message = result?.message ? `: ${snippet(result.message)}` : "";
    throw new NbiError("mutation", `${what} failed (${status})${message}`);
  }
}
