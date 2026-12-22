/**
 * Checks for a mutation written by the model (`plan_custom_mutation`). They test the
 * form, not the effect: the document is valid for the schema, changes nothing that
 * is removed or secret, and passes every value as a variable.
 */
import {
  getNamedType,
  isInputObjectType,
  isScalarType,
  Kind,
  parse,
  TypeInfo,
  typeFromAST,
  validate,
  visit,
  visitWithTypeInfo,
  type DocumentNode,
  type GraphQLInputType,
  type GraphQLNamedType,
  type OperationDefinitionNode,
} from "graphql";
import type { ApiIndex } from "../schema/store.js";
import { isSecretField, isSecretName } from "../schema/secrets.js";
import { ChangeRefused } from "./actions.js";

const MAX_DOCUMENT_CHARS = 5_000;
const MAX_VARIABLES_CHARS = 20_000;

/** Operations that stay out of free-form mode whatever their name says. */
const DENIED_OPERATIONS = new Set([
  "network.readDevices", // "executes a device reload"
  "network.configureDevice",
  "network.configureDiscoveredDevice",
  "network.globalVariables",
  "workflows.startWorkflow", // workflows can do anything: roadmap step 12
  "workflows.stopWorkflow",
]);

/** Operation names that remove, stop or reset something. */
const DESTRUCTIVE_NAME =
  /^(delete|remove|destroy|stop|reset|revoke|purge|reload|clear|cancel|close)/i;

/**
 * Operations that write configuration to devices (`configureDevice`, `enforceDomain`, `enforceAccessControlEngines`, ...).
 * Refused by name, so that an operation added in another XIQ-SE version is caught too. Deploying to devices
 * is done in the GUI, where _Enforce Preview_ shows what will change (docs/DESIGN.md §5).
 */
const DEPLOY_NAME = /^(configure|enforce)/i;

/**
 * List-mutation values that remove entries. `REPLACE` and `REPLACE_ALL` can drop
 * entries without naming them, so they are refused too (decision 2026-12-22).
 * The same goes for `RESET_ADD`, which drops the matching entries before it adds.
 */
const DESTRUCTIVE_VALUE = /^(REMOVE|DELETE|REPLACE|RESET|CLEAR|DISCARD|DESTROY)(_[A-Z_]+)?$/;

/** Input fields named like this remove entries, whatever their values are. */
const DESTRUCTIVE_KEY = /^(remove|delete)/i;

/** Python's "falsy": nothing is asked for by `false`, `[]`, `{}`, "" or null. */
function isEmpty(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === "") return true;
  return typeof value === "object" && Object.keys(value).length === 0;
}

export interface CheckedMutation {
  /** Where the result is in the response: `["network", "updateServiceDefinition"]`. */
  resultPath: [area: string, field: string];
  /** The schema's description of the operation, may be empty. */
  description: string;
}

function one<T>(items: readonly T[], what: string): T {
  const [first, ...rest] = items;
  if (first === undefined || rest.length > 0) throw new ChangeRefused(`Send exactly one ${what}.`);
  return first;
}

/** Input types reachable from a variable: refuse `Json` and secret-named fields. */
function checkInputType(type: GraphQLNamedType, seen: Set<string>, problems: Set<string>): void {
  if (seen.has(type.name)) return;
  seen.add(type.name);
  if (isScalarType(type) && type.name === "Json") {
    problems.add("a Json value cannot be checked, so it is refused");
  }
  if (!isInputObjectType(type)) return;
  for (const field of Object.values(type.getFields())) {
    const named = getNamedType(field.type);
    if (
      isScalarType(named) &&
      !["Boolean", "Int", "Float"].includes(named.name) &&
      isSecretName(field.name)
    ) {
      problems.add(`${type.name}.${field.name} is a secret field`);
    }
    checkInputType(named, seen, problems);
  }
}

function checkValues(value: unknown, key: string, problems: Set<string>): void {
  if (typeof value === "string") {
    if (DESTRUCTIVE_VALUE.test(value))
      problems.add(`the value ${value} removes or replaces entries`);
  } else if (Array.isArray(value)) {
    for (const item of value) checkValues(item, key, problems);
  } else if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (isSecretName(k)) problems.add(`the variable field "${k}" looks like a secret`);
      if (DESTRUCTIVE_KEY.test(k) && !isEmpty(v)) {
        problems.add(`the variable field "${k}" removes or replaces entries`);
      }
      checkValues(v, k, problems);
    }
  }
}

/** Throws `ChangeRefused` unless the document is one checkable mutation. */
export function checkMutation(
  index: ApiIndex,
  source: string,
  variables: Record<string, unknown>,
): CheckedMutation {
  const { schema } = index;
  if (source.length > MAX_DOCUMENT_CHARS) throw new ChangeRefused("The mutation is too long.");
  if (JSON.stringify(variables).length > MAX_VARIABLES_CHARS) {
    throw new ChangeRefused("The variables are too long.");
  }

  let document: DocumentNode;
  try {
    document = parse(source);
  } catch (err) {
    throw new ChangeRefused((err as Error).message);
  }
  const definition = one(document.definitions, "operation per call");
  if (definition.kind !== Kind.OPERATION_DEFINITION || definition.operation !== "mutation") {
    throw new ChangeRefused(
      "Only one mutation is allowed (no fragments, queries or subscriptions).",
    );
  }
  const operation: OperationDefinitionNode = definition;

  const errors = validate(schema, document);
  if (errors.length > 0) {
    const messages = errors.slice(0, 5).map((e) => e.message);
    throw new ChangeRefused(`Invalid mutation: ${messages.join(" ")} Use describe_type to check.`);
  }

  // mutation { <area> { <field>(...) { status ... } } }
  const area = one(operation.selectionSet.selections, "area in the mutation");
  const call =
    area.kind === Kind.FIELD && area.selectionSet
      ? one(area.selectionSet.selections, "operation in the area")
      : undefined;
  if (area.kind !== Kind.FIELD || call?.kind !== Kind.FIELD) {
    throw new ChangeRefused(
      "Use the form mutation { <area> { <operation>(input: $input) { status } } }.",
    );
  }
  const path: [string, string] = [area.name.value, call.name.value];
  const name = path.join(".");
  const known = index.operations.get(name);
  if (known?.kind !== "mutation") throw new ChangeRefused(`${name} is not a mutation.`);
  if (DENIED_OPERATIONS.has(name) || DESTRUCTIVE_NAME.test(path[1]) || DEPLOY_NAME.test(path[1])) {
    throw new ChangeRefused(
      `${name} is not allowed in custom mutations (it removes, stops or deploys to devices). ` +
        "Do it in the XIQ-SE GUI, or use a change from plan_change if one exists.",
    );
  }

  const problems = new Set<string>();
  const types = new TypeInfo(schema);
  let selectsStatus = false;
  visit(
    document,
    visitWithTypeInfo(types, {
      Field(node) {
        if (node.alias) problems.add("aliases are not allowed");
        if (node.directives?.length) problems.add("directives are not allowed");
        if (node.arguments?.some((a) => a.value.kind !== Kind.VARIABLE)) {
          problems.add("pass every argument as a variable, not as a literal");
        }
        const field = types.getFieldDef();
        const parent = types.getParentType();
        if (node.name.value === "status" && parent?.name !== schema.getMutationType()?.name) {
          selectsStatus = selectsStatus || node.name.value === "status";
        }
        if (field && isSecretField(node.name.value, field.type)) {
          problems.add(`${node.name.value} is a secret field, remove it`);
        }
      },
    }),
  );
  if (!selectsStatus) problems.add("select `status` (and `message`) so the result can be judged");

  const seen = new Set<string>();
  for (const declared of operation.variableDefinitions ?? []) {
    // A default is a value inside the document: XIQ-SE would use it, and no check below sees it.
    if (declared.defaultValue) {
      problems.add(`$${declared.variable.name.value} has a default value; pass it in variables`);
    }
    const type = typeFromAST(schema, declared.type as never) as GraphQLInputType | undefined;
    if (type) checkInputType(getNamedType(type), seen, problems);
  }
  checkValues(variables, "", problems);

  if (problems.size > 0) throw new ChangeRefused(`Mutation refused: ${[...problems].join("; ")}.`);
  return { resultPath: path, description: known.description };
}
