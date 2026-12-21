/** Decide whether a GraphQL document written by the model may be sent to XIQ-SE. */
import {
  getNamedType,
  GraphQLError,
  isObjectType,
  Kind,
  parse,
  TypeInfo,
  validate,
  visit,
  visitWithTypeInfo,
  type DocumentNode,
  type GraphQLSchema,
} from "graphql";
import { isAllowedQuery } from "./allowlist.js";
import { isSecretField, PAIR_TYPE } from "./secrets.js";

const MAX_QUERY_LENGTH = 10_000;

export class QueryRejected extends Error {
  override name = "QueryRejected";
}

/** Names of the areas under `Query`: network, accessControl, ... */
function areaTypes(schema: GraphQLSchema): Map<string, string> {
  const fields = Object.values(schema.getQueryType()?.getFields() ?? {});
  return new Map(fields.map((field) => [getNamedType(field.type).name, field.name]));
}

/**
 * Fields below the operation level that sound like they change something, e.g.
 * `Workflow.setNetworkGroups(networkGroups:)`. Only fields with arguments count.
 */
export function isSetterField(name: string, args: readonly unknown[]): boolean {
  return args.length > 0 && /^(set|add|remove|delete|create|update|clear|reset)[A-Z]/.test(name);
}

/** Throws `QueryRejected` unless the document is one read-only, secret-free query. */
export function checkQuery(schema: GraphQLSchema, source: string): void {
  if (source.length > MAX_QUERY_LENGTH) throw new QueryRejected("The query is too long.");

  let document: DocumentNode;
  try {
    document = parse(source);
  } catch (err) {
    throw new QueryRejected((err as GraphQLError).message);
  }

  const operations = document.definitions.filter((d) => d.kind === Kind.OPERATION_DEFINITION);
  if (operations.length !== 1) {
    throw new QueryRejected("Send exactly one operation per call.");
  }
  if (operations[0]?.operation !== "query") {
    throw new QueryRejected("Only queries are allowed: run_query is read-only.");
  }

  const errors = validate(schema, document);
  if (errors.length > 0) {
    const messages = errors.slice(0, 5).map((e) => e.message);
    throw new QueryRejected(`Invalid query: ${messages.join(" ")} Use describe_type to check.`);
  }

  const areas = areaTypes(schema);
  const problems = new Set<string>();
  // TypeInfo tracks the schema type at every point of the walk, fragments included.
  const types = new TypeInfo(schema);
  visit(
    document,
    visitWithTypeInfo(types, {
      Field(node) {
        const parent = types.getParentType();
        const name = node.name.value;
        if (!parent || name === "__typename") return;

        const area = areas.get(parent.name);
        if (parent === schema.getQueryType()) {
          const type = types.getType();
          if (name.startsWith("__") || !type || !isObjectType(getNamedType(type))) {
            problems.add(`"${name}" is not available`);
          }
        } else if (area && !isAllowedQuery(`${area}.${name}`)) {
          problems.add(
            `${area}.${name} is not on the read-only allowlist (it may change server state)`,
          );
        }

        const field = types.getFieldDef();
        if (field && !area && isSetterField(name, field.args)) {
          problems.add(`${parent.name}.${name} may change server state`);
        }
        if (field && isSecretField(name, field.type)) {
          problems.add(`${parent.name}.${name} is a secret field, remove it`);
        }
        if (PAIR_TYPE.test(parent.name) && node.alias) {
          problems.add(`aliases are not allowed inside ${parent.name}`);
        }
      },
      SelectionSet(node) {
        const type = types.getParentType() ?? types.getType();
        const name = type ? getNamedType(type).name : "";
        if (!PAIR_TYPE.test(name)) return;
        const selected = node.selections.map((s) => (s.kind === Kind.FIELD ? s.name.value : ""));
        const hasValue = selected.some((s) => s === "value" || s === "defaultValue");
        if (hasValue && !selected.some((s) => s === "name" || s === "key")) {
          problems.add(`select "name" or "key" next to "value" in ${name}`);
        }
      },
    }),
  );

  if (problems.size > 0) {
    throw new QueryRejected(`Query refused: ${[...problems].join("; ")}.`);
  }
}
