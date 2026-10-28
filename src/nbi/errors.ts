/**
 * One error type for everything that can go wrong when talking to XIQ-SE.
 * `kind` says what failed; `hint` is a human-oriented next step that tool
 * handlers pass on to the model/user.
 */
export type NbiErrorKind =
  | "network" // DNS, connection refused, TLS handshake
  | "timeout"
  | "auth" // token request failed or credentials rejected
  | "http" // non-2xx response from XIQ-SE
  | "graphql" // HTTP 200 with errors[] in the body
  | "mutation" // mutation returned status other than SUCCESS
  | "protocol"; // response we could not understand

export class NbiError extends Error {
  override name = "NbiError";

  constructor(
    readonly kind: NbiErrorKind,
    message: string,
    readonly details: { httpStatus?: number; hint?: string; cause?: unknown } = {},
  ) {
    super(message, { cause: details.cause });
  }

  get hint(): string | undefined {
    return this.details.hint;
  }

  /** Message plus hint, ready to show to the user. */
  toUserMessage(): string {
    return this.hint ? `${this.message}\nHint: ${this.hint}` : this.message;
  }
}

/** Shorten untrusted response text before putting it into an error message. */
export function snippet(text: string, max = 300): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? oneLine.slice(0, max) + "…" : oneLine;
}
