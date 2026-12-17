/**
 * Keeping passwords and keys away from the model.
 *
 * Two layers: secret schema fields are refused before a query is sent, and
 * free-form values (`Json`, "key=value" strings) are filtered in the result.
 */
import { getNamedType, isScalarType, type GraphQLOutputType } from "graphql";

/** Names that hold a secret whatever their value looks like. */
const STRONG =
  "password(?!repository|hashtype|attribute|exptime)|passwd(?!exptime)|passphrase|secret|community|keystore|auth_?key|priv_?key|psk";
/** Names that are secret only when the value is text (`credential` is also an object). */
const WEAK = "credential(?!type|name|id)|license_?key";

const STRONG_NAME = new RegExp(STRONG, "i");
const SECRET_NAME = new RegExp(`${STRONG}|${WEAK}`, "i");

export const REDACTED = "[redacted]";

/** True if selecting this schema field would return a secret. */
export function isSecretField(name: string, type: GraphQLOutputType): boolean {
  const named = getNamedType(type);
  // Booleans ("overrideSharedSecret"), numbers and enums carry no secret.
  // Objects are fine too: their own fields are checked.
  if (!isScalarType(named) || ["Boolean", "Int", "Float"].includes(named.name)) return false;
  return SECRET_NAME.test(name);
}

const NAME = `[\\w.-]*(?:${STRONG}|${WEAK})[\\w.-]*`;
/** `sharedSecret=abc`, `password: abc`, `"communityName":"abc"` */
const KEY_VALUE = new RegExp(`(${NAME}["']?\\s*[=:]\\s*)("[^"]*"|'[^']*'|[^\\s,;&<>}\\]]+)`, "gi");
/** `<password>abc</password>` */
const XML_ELEMENT = new RegExp(`(<(${NAME})(?:\\s[^<>]*)?>)[^<]+(</\\2>)`, "gi");

export function redactText(text: string): string {
  return text.replace(XML_ELEMENT, `$1${REDACTED}$3`).replace(KEY_VALUE, `$1${REDACTED}`);
}

/** Filter a query result, whatever its shape. */
export function redactResult(value: unknown, key = ""): unknown {
  if (typeof value === "string") return SECRET_NAME.test(key) ? REDACTED : redactText(value);
  if (Array.isArray(value)) return value.map((item) => redactResult(item, key));
  if (value === null || typeof value !== "object") return value;
  if (STRONG_NAME.test(key)) return REDACTED;

  const entries = Object.entries(value);
  // `{ key: "sharedSecret", value: "abc" }` and `{ name: "password", value: "abc" }`
  const label = entries.find(([k]) => k === "key" || k === "name")?.[1];
  const secretPair = typeof label === "string" && SECRET_NAME.test(label);
  return Object.fromEntries(
    entries.map(([k, v]) => [k, secretPair && k === "value" ? REDACTED : redactResult(v, k)]),
  );
}
