/**
 * The schema of each profile, downloaded on first use. Customers run different
 * versions, so it comes from the instance itself; identical schemas share one index.
 */
import { createHash } from "node:crypto";
import { getNamedType, type GraphQLSchema } from "graphql";
import { createBm25Engine } from "../search/bm25.js";
import type { SearchEngine, SearchEngineFactory } from "../search/engine.js";
import type { ToolContext } from "../tools/context.js";
import { parseSchema } from "./load.js";
import { listOperations, type Operation } from "./operations.js";

export interface ApiIndex {
  schema: GraphQLSchema;
  operations: Map<string, Operation>;
  /** Separate engines, so mutations never crowd out queries. */
  queries: SearchEngine;
  mutations: SearchEngine;
}

export function buildIndex(sdl: string, createEngine: SearchEngineFactory): ApiIndex {
  const schema = parseSchema(sdl);
  const operations = listOperations(schema);
  const engine = (kind: Operation["kind"]) =>
    createEngine(
      operations
        .filter((op) => op.kind === kind)
        .map((op) => ({
          id: op.name,
          title: op.name,
          text: [
            op.description,
            ...op.field.args.map((a) => a.name),
            getNamedType(op.field.type).name,
          ].join(" "),
        })),
    );
  return {
    schema,
    operations: new Map(operations.map((op) => [op.name, op])),
    queries: engine("query"),
    mutations: engine("mutation"),
  };
}

export class SchemaStore {
  private readonly byContext = new WeakMap<ToolContext, Promise<ApiIndex>>();
  private readonly byHash = new Map<string, ApiIndex>();

  constructor(private readonly createEngine: SearchEngineFactory = createBm25Engine) {}

  get(ctx: ToolContext): Promise<ApiIndex> {
    let index = this.byContext.get(ctx);
    if (!index) {
      index = this.load(ctx);
      this.byContext.set(ctx, index);
      // Forget a failure, so the next call tries again.
      index.catch(() => this.byContext.delete(ctx));
    }
    return index;
  }

  private async load(ctx: ToolContext): Promise<ApiIndex> {
    const sdl = await ctx.client.fetchSchema();
    const hash = createHash("sha256")
      // The header holds the download time, which must not make every copy unique.
      .update(sdl.replace(/^\s*#.*$/gm, ""))
      .digest("hex");
    let index = this.byHash.get(hash);
    if (!index) {
      index = buildIndex(sdl, this.createEngine);
      this.byHash.set(hash, index);
    }
    return index;
  }
}
