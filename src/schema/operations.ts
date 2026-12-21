/** The NBI as a flat list of operations (`<area>.<field>`), and a query template for each. */
import {
  getNamedType,
  isEnumType,
  isInterfaceType,
  isListType,
  isNonNullType,
  isObjectType,
  isScalarType,
  type GraphQLField,
  type GraphQLNamedType,
  type GraphQLSchema,
} from "graphql";
import { isAllowedQuery } from "./allowlist.js";
import { DESCRIPTIONS } from "./descriptions.js";
import { commentOf } from "./load.js";
import { isSetterField } from "./guard.js";
import { isSecretField, PAIR_TYPE } from "./secrets.js";

export interface Operation {
  /** e.g. "network.devices" */
  name: string;
  kind: "query" | "mutation";
  description: string;
  /** e.g. "device(ip: String): Device" */
  signature: string;
  /** Whether `run_query` accepts it. */
  runnable: boolean;
  field: GraphQLField<unknown, unknown>;
}

export function listOperations(schema: GraphQLSchema): Operation[] {
  const roots = [
    ["query", schema.getQueryType()],
    ["mutation", schema.getMutationType()],
  ] as const;

  return roots.flatMap(([kind, root]) =>
    Object.values(root?.getFields() ?? {}).flatMap((area) => {
      const type = getNamedType(area.type);
      if (!isObjectType(type)) return [];
      return Object.values(type.getFields()).map((field) => {
        const name = `${area.name}.${field.name}`;
        const args = field.args.map((a) => `${a.name}: ${String(a.type)}`).join(", ");
        return {
          name,
          kind,
          description: commentOf(field.astNode) || DESCRIPTIONS[name] || "",
          signature: `${field.name}${args ? `(${args})` : ""}: ${String(field.type)}`,
          runnable: kind === "query" && isAllowedQuery(name),
          field,
        };
      });
    }),
  );
}

const MAX_FIELDS = 8;
/** Fields that identify a thing or say how it is doing; picked first. */
const PREFERRED =
  /^(ip|ipAddress|name|sysName|nickName|macAddress|status|up|down|firmware|sitePath|deviceDisplayFamily|success|message|errorMessage|count|totalCount|hasMore|switchIP|switchPortId|userName|state)$/;
/** With fewer leaf fields than this, the type is a wrapper: also look one level down. */
const WRAPPER_LEAVES = 6;

function isLeaf(type: GraphQLNamedType): boolean {
  return isScalarType(type) || isEnumType(type);
}

/**
 * A short default selection: some scalar fields, plus one level into the first
 * list or nested object (result wrappers such as `{ success endSystems { … } }`).
 */
function selection(type: GraphQLNamedType, depth: number): string {
  if (isLeaf(type)) return "";
  if (!isObjectType(type) && !isInterfaceType(type)) return "{ __typename }";

  const fields = Object.values(type.getFields()).filter(
    (f) =>
      !f.args.some((a) => isNonNullType(a.type)) &&
      !isSecretField(f.name, f.type) &&
      !isSetterField(f.name, f.args),
  );
  const pairType = PAIR_TYPE.test(type.name);
  const leaves = fields
    .filter((f) => isLeaf(getNamedType(f.type)) && !f.deprecationReason)
    .sort((a, b) => Number(PREFERRED.test(b.name)) - Number(PREFERRED.test(a.name)))
    .slice(0, pairType ? undefined : MAX_FIELDS)
    .map((f) => f.name);

  if (depth > 0 && leaves.length < WRAPPER_LEAVES) {
    const objects = fields.filter((f) => !isLeaf(getNamedType(f.type)));
    const nested = objects.find((f) => isListType(f.type)) ?? objects[0];
    if (nested) leaves.push(`${nested.name} ${selection(getNamedType(nested.type), depth - 1)}`);
  }
  return `{ ${leaves.length > 0 ? leaves.join(" ") : "__typename"} }`;
}

/** A ready-to-edit document for an operation, with all values as GraphQL variables. */
export function queryTemplate(operation: Operation): string {
  const [area, name] = operation.name.split(".") as [string, string];
  const { args } = operation.field;
  const declared = args.map((a) => `$${a.name}: ${String(a.type)}`).join(", ");
  const passed = args.map((a) => `${a.name}: $${a.name}`).join(", ");
  const body = selection(getNamedType(operation.field.type), 1);
  const call = `${name}${passed ? `(${passed})` : ""}${body ? ` ${body}` : ""}`;
  return `${operation.kind}${declared ? ` (${declared})` : ""} { ${area} { ${call} } }`;
}
