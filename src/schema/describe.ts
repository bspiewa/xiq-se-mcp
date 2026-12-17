/** Text description of one schema type, for `describe_type`. */
import {
  isEnumType,
  isInputObjectType,
  isInterfaceType,
  isObjectType,
  isUnionType,
  type GraphQLSchema,
} from "graphql";
import { commentOf } from "./load.js";
import { isSecretField } from "./secrets.js";

export interface TypeDescription {
  name: string;
  kind: "object" | "interface" | "input" | "enum" | "union" | "scalar";
  /** One line per field, enum value or union member. */
  members: string[];
}

const note = (text: string) => (text ? `  # ${text}` : "");

/** The exact type name, or else a case-insensitive match. */
function findType(schema: GraphQLSchema, name: string) {
  const lower = name.toLowerCase();
  return (
    schema.getType(name) ??
    Object.values(schema.getTypeMap()).find((t) => t.name.toLowerCase() === lower)
  );
}

export function describeType(schema: GraphQLSchema, name: string): TypeDescription {
  const type = findType(schema, name);
  if (!type) {
    const similar = Object.keys(schema.getTypeMap())
      .filter((n) => n.toLowerCase().includes(name.toLowerCase()))
      .slice(0, 10);
    const hint = similar.length > 0 ? ` Similar: ${similar.join(", ")}.` : "";
    throw new Error(`Unknown type "${name}".${hint}`);
  }
  const base = { name: type.name };

  if (isObjectType(type) || isInterfaceType(type)) {
    const members = Object.values(type.getFields()).map((f) => {
      const args = f.args.map((a) => `${a.name}: ${String(a.type)}`).join(", ");
      const secret = isSecretField(f.name, f.type) ? " (secret, refused)" : "";
      return `${f.name}${args ? `(${args})` : ""}: ${String(f.type)}${secret}${note(commentOf(f.astNode))}`;
    });
    return { ...base, kind: isObjectType(type) ? "object" : "interface", members };
  }
  if (isInputObjectType(type)) {
    const members = Object.values(type.getFields()).map(
      (f) => `${f.name}: ${String(f.type)}${note(commentOf(f.astNode))}`,
    );
    return { ...base, kind: "input", members };
  }
  if (isEnumType(type)) {
    return { ...base, kind: "enum", members: type.getValues().map((v) => v.name) };
  }
  if (isUnionType(type)) {
    return { ...base, kind: "union", members: type.getTypes().map((t) => t.name) };
  }
  return { ...base, kind: "scalar", members: [] };
}
