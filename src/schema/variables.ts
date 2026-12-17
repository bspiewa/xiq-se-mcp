/**
 * XIQ-SE answers "Internal Server Error" when a query declares a variable that
 * gets no value (seen in 26.11), although leaving the argument out works. So we
 * remove such variables, and the arguments using them, before sending.
 */
import { Kind, parse, print, visit, type ASTNode } from "graphql";

export function dropUnsetVariables(source: string, variables: Record<string, unknown>): string {
  const unset = new Set<string>();
  const document = parse(source);
  visit(document, {
    VariableDefinition(node) {
      const name = node.variable.name.value;
      const required = node.type.kind === Kind.NON_NULL_TYPE;
      if (!required && !node.defaultValue && !(name in variables)) unset.add(name);
    },
  });
  if (unset.size === 0) return source;

  const isUnset = (value: ASTNode) => value.kind === Kind.VARIABLE && unset.has(value.name.value);
  // Returning `null` from a visitor removes the node from the tree.
  const cleaned = visit(document, {
    VariableDefinition: (node) => (unset.has(node.variable.name.value) ? null : undefined),
    Argument: (node) => (isUnset(node.value) ? null : undefined),
    ObjectField: (node) => (isUnset(node.value) ? null : undefined),
  });
  return print(cleaned);
}
