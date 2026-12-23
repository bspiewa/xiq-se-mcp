/**
 * `list_profiles` — which XIQ-SE instances are configured.
 * `check_connection` — verify that the configured XIQ-SE is reachable and the
 * credentials work. The first thing to run against a new customer instance.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Instances } from "../instances.js";
import type { ToolContext } from "./context.js";
import { profileParam } from "./profile-param.js";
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

export function registerConnectionTools(server: McpServer, instances: Instances): void {
  server.registerTool(
    "list_profiles",
    {
      title: "List XIQ-SE profiles",
      description:
        "List the configured profiles (one per XIQ-SE instance) with address, auth method and " +
        "whether changes are allowed. Does not connect to any of them.",
      outputSchema: {
        profiles: z.array(
          z.object({
            name: z.string(),
            host: z.string(),
            port: z.number(),
            auth: z.enum(["oauth", "basic"]),
            enableWrites: z.boolean(),
            customMutations: z.boolean(),
          }),
        ),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      // Both flags as of now: a profile can be switched back without a restart.
      const profiles = instances.list().map((p) => ({
        ...p,
        enableWrites: instances.writesEnabled(p.name),
        customMutations: instances.customMutationsEnabled(p.name),
      }));
      const lines = profiles.map(
        (p) =>
          `${p.name}: ${p.host}:${p.port} (${p.enableWrites ? "writes ENABLED" : "read-only"})`,
      );
      return ok(lines.join("\n"), { profiles });
    },
  );

  server.registerTool(
    "check_connection",
    {
      title: "Check XIQ-SE connection",
      description:
        "Check that a profile's XIQ-SE instance is reachable and that authentication works. " +
        "Returns the instance label, URL, XIQ-SE version, auth method, token roles and round-trip latency.",
      inputSchema: { profile: profileParam(instances) },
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
    async ({ profile }) => {
      try {
        const ctx = await instances.get(profile);
        const { config, client, auth } = ctx;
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
          writesEnabled: instances.writesEnabled(profile),
          latencyMs,
        };
        const lines = [
          `[${config.label}] Connected to ${config.baseUrl} (${latencyMs} ms, auth: ${info.kind}).`,
          version ? `XIQ-SE version: ${version}` : undefined,
          info.roles ? `Token roles: ${info.roles.join(", ")}` : undefined,
          config.tls.verify ? undefined : "TLS certificate verification is OFF.",
          `Writes: ${instances.writesEnabled(profile) ? "ENABLED" : "disabled"}.`,
        ];
        return ok(lines.filter(Boolean).join("\n"), structured);
      } catch (err) {
        return fail(profile, err);
      }
    },
  );
}
