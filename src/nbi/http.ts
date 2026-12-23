/**
 * Thin wrapper around fetch: TLS options, timeout, and readable network errors.
 *
 * We use `fetch` and `Agent` from the `undici` package rather than Node's
 * global fetch. They are the same implementation (Node's fetch *is* undici),
 * but the global one bundles its own undici version and does not reliably
 * accept an `Agent` from a different version — which we need for TLS options.
 */
import { Agent, fetch, type Dispatcher, type RequestInit } from "undici";
import type { TlsConfig } from "../config.js";
import { NbiError } from "./errors.js";

export interface HttpOptions {
  /** Connection pool + TLS settings. Tests pass an undici `MockAgent`. */
  dispatcher: Dispatcher;
  timeoutMs: number;
}

export function createDispatcher(tls: TlsConfig): Agent {
  return new Agent({
    connect: {
      rejectUnauthorized: tls.verify,
      ...(tls.ca ? { ca: tls.ca } : {}),
    },
  });
}

const TLS_ERROR_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

/** Find a Node error code (e.g. "ECONNREFUSED") somewhere in the `cause` chain. */
function errorCode(err: unknown): string | undefined {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string") return code;
    current = current.cause;
  }
  return undefined;
}

function networkHint(code: string | undefined): string | undefined {
  if (code && TLS_ERROR_CODES.has(code)) {
    return "TLS certificate verification failed. Configure the CA that signed the XIQ-SE certificate, or turn verification off for self-signed certificates.";
  }
  switch (code) {
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return "Host name not resolved. Check the host name and DNS / VPN.";
    case "ECONNREFUSED":
      return "Connection refused. Check the port (default 8443) and that XIQ-SE is running.";
    case "ETIMEDOUT":
    case "EHOSTUNREACH":
    case "ENETUNREACH":
    case "UND_ERR_CONNECT_TIMEOUT":
      return "Host not reachable. Check VPN / routing / firewall to XIQ-SE.";
    default:
      return undefined;
  }
}

export async function httpRequest(
  url: string,
  init: RequestInit,
  options: HttpOptions,
): Promise<{ status: number; ok: boolean; text: string }> {
  try {
    const response = await fetch(url, {
      ...init,
      dispatcher: options.dispatcher,
      signal: AbortSignal.timeout(options.timeoutMs),
    });
    // Read the body here, so a timeout or broken connection halfway gets the same message.
    return { status: response.status, ok: response.ok, text: await response.text() };
  } catch (err) {
    if (err instanceof Error && err.name === "TimeoutError") {
      throw new NbiError("timeout", `XIQ-SE did not answer within ${options.timeoutMs} ms`, {
        hint: "Increase XIQSE_TIMEOUT_MS or narrow the request.",
        cause: err,
      });
    }
    const code = errorCode(err);
    throw new NbiError(
      "network",
      `Cannot reach XIQ-SE at ${new URL(url).host}${code ? ` (${code})` : ""}`,
      { hint: networkHint(code), cause: err },
    );
  }
}
