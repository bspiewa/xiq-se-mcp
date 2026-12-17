/**
 * Parse the SDL that XIQ-SE serves at `/nbi/graphql/schema.idl`.
 *
 * That file is not quite valid GraphQL: a few types have an empty `{ }` body,
 * custom scalars are used without being declared, and descriptions are `#`
 * comments (which GraphQL drops). All three are handled here.
 */
import {
  buildASTSchema,
  concatAST,
  parse,
  specifiedScalarTypes,
  TokenKind,
  visit,
  type ASTNode,
  type DocumentNode,
  type GraphQLSchema,
} from "graphql";

/** An empty body, possibly holding only comments. */
const EMPTY_BODY = /\{(?:\s|#[^\n]*(?:\n|$))*\}/g;

export function parseSchema(sdl: string): GraphQLSchema {
  const document = parse(sdl.replace(EMPTY_BODY, ""));
  const scalars = undeclaredTypes(document).map((name) => `scalar ${name}`);
  const full = scalars.length > 0 ? concatAST([document, parse(scalars.join("\n"))]) : document;
  // `assumeValid`: the server's schema is what it is; do not reject it for types without fields.
  return buildASTSchema(full, { assumeValid: true, assumeValidSDL: true });
}

function undeclaredTypes(document: DocumentNode): string[] {
  const defined = new Set(specifiedScalarTypes.map((type) => type.name));
  for (const definition of document.definitions) {
    if ("name" in definition && definition.name) defined.add(definition.name.value);
  }
  const missing = new Set<string>();
  visit(document, {
    NamedType(node) {
      if (!defined.has(node.name.value)) missing.add(node.name.value);
    },
  });
  return [...missing];
}

/**
 * The `#` comment lines directly above a definition. graphql-js keeps comments in
 * the token list, so we walk backwards from the node's first token.
 */
export function commentOf(node: ASTNode | null | undefined): string {
  const lines: string[] = [];
  let token = node?.loc?.startToken.prev;
  // `token.prev.line !== token.line`: skip comments that trail the previous line's code.
  while (token?.kind === TokenKind.COMMENT && token.prev?.line !== token.line) {
    lines.unshift(token.value.trim());
    token = token.prev;
  }
  return lines.filter((line) => !/^-*$/.test(line)).join(" ");
}
