/**
 * `check_connection` — verify that the configured XIQ-SE is reachable and the
 * credentials work. The first thing to run against a new customer instance.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ToolContext } from "./context.js";
import { fail, ok } from "./result.js";

const SERVER_VERSION_QUERY = "query ServerVersion { administration { serverInfo { version } } }";

/** XIQ-SE version, or undefined if the account may not read administration data. */
async function serverVersion(ctx: ToolContext): Promise<string | undefined> {
  try {
    const data = await ctx.client.query<{
      administration: { serverInfo: { version: string | null } | null } | null;
    }>(SERVER_VERSION_QUERY, {}, "ServerVersion");
    return data.administration?.serverInfo?.version ?? undefined;
  } catch (err) {
    ctx.logger.debug(`Cannot read server version: ${(err as Error).message}`);
    return undefined;
  }
}

export function registerConnectionTools(server: McpServer, ctx: ToolContext): void {
  const { config, client, auth } = ctx;

  server.registerTool(
    "check_connection",
    {
      title: "Check XIQ-SE connection",
      description:
        "Check that the configured XIQ-SE instance is reachable and that authentication works. " +
        "Returns the instance label, URL, XIQ-SE version, auth method, token roles and round-trip latency.",
      outputSchema: {
        instance: z.string(),
        baseUrl: z.string(),
        serverVersion: z.string().optional(),
        auth: z.enum(["oauth", "basic"]),
        roles: z.array(z.string()).optional(),
        tokenExpiresAt: z.string().optional(),
        tlsVerify: z.boolean(),
        writesEnabled: z.boolean(),
        latencyMs: z.number(),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => {
      try {
        const { latencyMs } = await client.ping();
        const version = await serverVersion(ctx);
        const info = auth.info();
        const structured = {
          instance: config.label,
          baseUrl: config.baseUrl,
          ...(version ? { serverVersion: version } : {}),
          auth: info.kind,
          ...(info.roles ? { roles: info.roles } : {}),
          ...(info.tokenExpiresAt ? { tokenExpiresAt: info.tokenExpiresAt } : {}),
          tlsVerify: config.tls.verify,
          writesEnabled: config.enableWrites,
          latencyMs,
        };
        const lines = [
          `[${config.label}] Connected to ${config.baseUrl} (${latencyMs} ms, auth: ${info.kind}).`,
          version ? `XIQ-SE version: ${version}` : undefined,
          info.roles ? `Token roles: ${info.roles.join(", ")}` : undefined,
          config.tls.verify ? undefined : "TLS certificate verification is OFF.",
          `Write tools: ${config.enableWrites ? "ENABLED" : "disabled"}.`,
        ];
        return ok(lines.filter(Boolean).join("\n"), structured);
      } catch (err) {
        return fail(config.label, err);
      }
    },
  );
}
