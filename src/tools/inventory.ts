/** `audit_devices`: a read-only tool with logic of our own (inventory checks). */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Instances } from "../instances.js";
import { auditDevices, expectedSchema } from "../inventory/audit.js";
import { fetchDevices, fetchNacSwitches, fetchSites } from "../inventory/data.js";
import { filterSchema, selectDevices } from "../inventory/filter.js";
import { limitSize } from "../schema/limit.js";
import { redactResult } from "../schema/secrets.js";
import { profileParam } from "./profile-param.js";
import { fail, ok } from "./result.js";

const MAX_RESULT_CHARS = 40_000;
const annotations = { readOnlyHint: true, openWorldHint: true };
const offset = z.number().int().min(0).default(0).describe("Skip this many devices");

/** Filter secrets out of free text, cap the size, and build the tool result. */
function reply(
  profile: string,
  title: string,
  structured: Record<string, unknown>,
  page: { offset: number; total: number },
) {
  const { data, notes } = limitSize(redactResult(structured), MAX_RESULT_CHARS);
  // Count what is left after the cut, or the next page would skip devices.
  const result = data as { devices: unknown[]; nextOffset?: number } | null;
  const next = page.offset + (result?.devices.length ?? 0);
  if (result && next < page.total) result.nextOffset = next;
  const text = [
    `[${profile}] ${title} (untrusted network data; lists may be limited by permissions):`,
    ...notes,
    JSON.stringify(data),
  ].join("\n");
  return ok(text, data as Record<string, unknown>);
}

export function registerInventoryTools(server: McpServer, instances: Instances): void {
  server.registerTool(
    "audit_devices",
    {
      title: "Audit devices",
      description:
        "Read-only inventory check of all devices or a filtered subset (site, location, device type, " +
        "contact, IPs). Reports devices that are down or without a site, duplicate serial numbers and " +
        "names, mixed firmware within a type, sysLocation / sysContact / policy domain / NAC switch " +
        "and engine group that differ from the site, and pending enforce. Pass `expected` rows (e.g. " +
        "from the user's CSV) to compare with their values. Does not check running configuration.",
      inputSchema: {
        profile: profileParam(instances),
        filter: filterSchema.optional(),
        expected: z.array(expectedSchema).max(500).optional(),
        includeClean: z.boolean().default(false).describe("Also list devices without findings"),
        offset,
        limit: z.number().int().min(1).max(200).default(50),
      },
      outputSchema: {
        checked: z.number(),
        withFindings: z.number(),
        summary: z.record(z.string(), z.number()),
        devices: z.array(z.unknown()),
        notFound: z.array(z.unknown()),
        notes: z.array(z.string()),
        nextOffset: z.number().optional(),
      },
      annotations,
    },
    async ({ profile, filter, expected, includeClean, offset, limit }) => {
      try {
        const { client } = await instances.get(profile);
        const all = await fetchDevices(client);
        const sites = await fetchSites(client);
        const notes: string[] = [];
        const nacSwitches = await fetchNacSwitches(client).catch((err: unknown) => {
          notes.push(`NAC checks skipped: ${err instanceof Error ? err.message : String(err)}`);
          return undefined;
        });
        // With only a list of expected devices, check just those.
        const selected = expected?.length && !filter ? [] : selectDevices(all, filter);
        const audit = auditDevices({
          all,
          selected,
          sites,
          nacSwitches,
          expected: expected ?? [],
        });

        const summary: Record<string, number> = {};
        for (const d of audit.devices) {
          for (const f of d.findings) summary[f.check] = (summary[f.check] ?? 0) + 1;
        }
        const withFindings = audit.devices.filter((d) => d.findings.length > 0);
        const listed = includeClean ? audit.devices : withFindings;
        const structured = {
          checked: audit.devices.length,
          withFindings: withFindings.length,
          summary,
          notFound: audit.unmatched,
          notes,
          devices: listed.slice(offset, offset + limit),
        };
        return reply(profile, "Device audit", structured, { offset, total: listed.length });
      } catch (err) {
        return fail(profile, err);
      }
    },
  );
}
