/**
 * The changes `plan_change` supports: a closed list, each with a fixed mutation.
 * The model chooses an action and its values; it never writes a mutation itself.
 */
import { z } from "zod";
import type { NbiClient } from "../nbi/client.js";
import { ChangeRefused, OUTPUT, type PreparedChange } from "./plans.js";
import { policyChangeSchema, preparePolicyChange } from "./policy.js";
import { prepareServiceChange, serviceChangeSchemas } from "./service-definitions.js";
import { prepareWorkflowRun, workflowChangeSchema } from "./workflows.js";

const mac = z
  .string()
  .regex(/^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i, "expected a MAC like 00:00:5E:00:53:01");
const group = z.string().min(1).max(255).describe("End-system group of type MAC");
const ips = z
  .array(z.union([z.ipv4(), z.ipv6()]))
  .min(1)
  .max(20)
  .describe("IP addresses of managed devices");
const reauthenticate = z
  .boolean()
  .optional()
  .describe("Also reauthenticate the end system, so the new group applies now");

/**
 * A *discriminated union*: `action` says which of the shapes this is, and after
 * `switch (change.action)` TypeScript knows which fields exist.
 * Python analogy: pydantic models in a `Union` with `Field(discriminator="action")`.
 */
export const changeSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("add_mac_to_group"),
    group,
    mac,
    description: z.string().max(255).optional(),
    removeFromOtherGroups: z.boolean().optional(),
    reauthenticate,
  }),
  z.strictObject({ action: z.literal("remove_mac_from_group"), group, mac, reauthenticate }),
  z.strictObject({ action: z.literal("reauthenticate"), mac }),
  z.strictObject({ action: z.literal("rediscover_devices"), ips }),
  z.strictObject({
    action: z.literal("create_archive"),
    ips,
    name: z.string().min(1).max(64).describe("Name of the configuration archive"),
  }),
  ...serviceChangeSchemas,
  policyChangeSchema,
  workflowChangeSchema,
]);

export type Change = z.infer<typeof changeSchema>;

// Group members are read from `values`. On 26.11 `endSystemInGroups` returns null and
// `GroupInfo.valueCount` returns 0 even for a MAC that is in the group.
const GROUP_QUERY =
  "query PlanGroup($group: String!) { accessControl { group(name: $group) { name typeStr values } } }";
const ALL_GROUPS_QUERY =
  "query PlanAllGroups { accessControl { allGroups { name typeStr values } } }";

interface Group {
  name: string;
  typeStr: string | null;
  values: (string | null)[] | null;
}

interface GroupState {
  accessControl: { group: Group | null };
}

interface AllGroupsState {
  accessControl: { allGroups: (Group | null)[] | null };
}

const END_SYSTEM_QUERY =
  "query PlanEndSystem($mac: String) { accessControl { endSystemByMac(macAddress: $mac) { " +
  "success endSystem { macAddress ipAddress hostName username state switchIP switchPortId } } } }";

interface EndSystemState {
  accessControl: { endSystemByMac: { endSystem: Record<string, unknown> | null } | null };
}

const DEVICE_QUERY =
  "query PlanDevice($ip: String) { network { device(ip: $ip) { id ip sysName up } } }";

interface DeviceState {
  network: {
    device: { id: number | null; ip: string; sysName: string | null; up: boolean | null } | null;
  };
}

/** XIQ-SE writes MAC addresses in upper case with colons. */
function normalizeMac(value: string): string {
  return value.toUpperCase().replaceAll("-", ":");
}

function hasMember(group: Group, address: string): boolean {
  return (group.values ?? []).some((value) => value !== null && normalizeMac(value) === address);
}

async function groupState(client: NbiClient, name: string, address: string) {
  const data = await client.query<GroupState>(GROUP_QUERY, { group: name });
  const found = data.accessControl.group;
  if (!found) throw new ChangeRefused(`There is no end-system group "${name}".`);
  if (found.typeStr !== "MAC") {
    throw new ChangeRefused(`Group "${name}" has type ${found.typeStr ?? "unknown"}, not MAC.`);
  }
  return {
    group: { name: found.name, type: found.typeStr, memberCount: found.values?.length ?? 0 },
    isMember: hasMember(found, address),
  };
}

/** Names of the other MAC groups that contain the address. */
async function otherGroupsOf(client: NbiClient, name: string, address: string): Promise<string[]> {
  const data = await client.query<AllGroupsState>(ALL_GROUPS_QUERY);
  return (data.accessControl.allGroups ?? []).flatMap((g) =>
    g && g.typeStr === "MAC" && g.name !== name && hasMember(g, address) ? [g.name] : [],
  );
}

async function readDevices(client: NbiClient, addresses: string[]) {
  const devices = [];
  for (const ip of new Set(addresses)) {
    const data = await client.query<DeviceState>(DEVICE_QUERY, { ip });
    if (!data.network.device) throw new ChangeRefused(`No managed device has the address ${ip}.`);
    devices.push(data.network.device);
  }
  return devices;
}

function downWarnings(devices: { ip: string; up: boolean | null }[]): string[] {
  return devices.filter((d) => d.up === false).map((d) => `${d.ip} is down.`);
}

/** Read the current state and build the mutation. Changes nothing. */
export async function prepareChange(client: NbiClient, change: Change): Promise<PreparedChange> {
  switch (change.action) {
    case "add_mac_to_group": {
      const address = normalizeMac(change.mac);
      const current = {
        ...(await groupState(client, change.group, address)),
        otherGroups: await otherGroupsOf(client, change.group, address),
      };
      const warnings = [];
      if (current.isMember) warnings.push(`${address} is already in "${change.group}".`);
      if (current.otherGroups.length > 0) {
        const names = current.otherGroups.join(", ");
        warnings.push(
          change.removeFromOtherGroups
            ? `It will be removed from other groups: ${names}.`
            : `It is also in other groups and will stay there: ${names}.`,
        );
      }
      if (change.reauthenticate) warnings.push("The end system will be reauthenticated.");
      return {
        summary: `Add ${address} to end-system group "${change.group}".`,
        warnings,
        current,
        mutation: `mutation AddMac($input: GroupAddEntryInput) { accessControl { addMACToEndSystemGroup(input: $input) { ${OUTPUT} } } }`,
        variables: {
          input: {
            group: change.group,
            value: address,
            description: change.description,
            removeFromOtherGroups: change.removeFromOtherGroups,
            reauthenticate: change.reauthenticate,
          },
        },
        resultPath: ["accessControl", "addMACToEndSystemGroup"],
      };
    }
    case "remove_mac_from_group": {
      const address = normalizeMac(change.mac);
      const current = await groupState(client, change.group, address);
      const warnings = [];
      if (!current.isMember) {
        warnings.push(`${address} is not in "${change.group}".`);
      }
      if (change.reauthenticate) warnings.push("The end system will be reauthenticated.");
      return {
        summary: `Remove ${address} from end-system group "${change.group}".`,
        warnings,
        current,
        mutation: `mutation RemoveMac($input: GroupRemoveEntryInput) { accessControl { removeMACFromEndSystemGroup(input: $input) { ${OUTPUT} } } }`,
        variables: {
          input: { group: change.group, value: address, reauthenticate: change.reauthenticate },
        },
        resultPath: ["accessControl", "removeMACFromEndSystemGroup"],
      };
    }
    case "reauthenticate": {
      const address = normalizeMac(change.mac);
      const data = await client.query<EndSystemState>(END_SYSTEM_QUERY, { mac: address });
      const endSystem = data.accessControl.endSystemByMac?.endSystem;
      if (!endSystem) throw new ChangeRefused(`XIQ-SE knows no end system ${address}.`);
      return {
        summary: `Reauthenticate end system ${address}.`,
        warnings: ["Its network access may be interrupted."],
        current: endSystem,
        mutation: `mutation Reauthenticate($input: ReauthenticationInput) { accessControl { reauthenticate(input: $input) { ${OUTPUT} } } }`,
        variables: { input: { macAddress: address } },
        resultPath: ["accessControl", "reauthenticate"],
      };
    }
    case "rediscover_devices": {
      const devices = await readDevices(client, change.ips);
      return {
        summary: `Rediscover ${devices.map((d) => d.ip).join(", ")}.`,
        warnings: downWarnings(devices),
        current: devices,
        mutation: `mutation Rediscover($input: RediscoverDeviceInput!) { network { rediscoverDevices(input: $input) { ${OUTPUT} results { ipAddress status message } } } }`,
        variables: { input: { devices: devices.map((d) => ({ ipAddress: d.ip })) } },
        resultPath: ["network", "rediscoverDevices"],
      };
    }
    case "create_archive": {
      const devices = await readDevices(client, change.ips);
      return {
        summary: `Archive the configuration of ${devices.map((d) => d.ip).join(", ")} as "${change.name}".`,
        warnings: [
          "On Fabric Engine, archiving first saves the running configuration: unsaved changes become saved.",
          ...downWarnings(devices),
        ],
        current: devices,
        mutation: `mutation CreateArchive($input: CreateArchiveInput!) { inventory { createArchive(input: $input) { ${OUTPUT} results { ipAddress status message } } } }`,
        variables: {
          input: {
            // `id` is the device id. With only an address, 26.11 answers "Not found"
            // (docs/DESIGN.md §4).
            archives: devices.map((d) => ({
              id: d.id,
              ipAddress: d.ip,
              archiveName: change.name,
            })),
          },
        },
        resultPath: ["inventory", "createArchive"],
      };
    }
    case "remove_vlan_from_service_definition":
    case "add_vlan_to_service_definition":
    case "remove_l2_service_from_service_definition":
    case "add_service_definition_rows":
      return prepareServiceChange(client, change);
    case "edit_policy_domain":
      return preparePolicyChange(client, change);
    case "run_workflow": {
      if (change.deviceIp !== undefined) await readDevices(client, [change.deviceIp]);
      return prepareWorkflowRun(client, change);
    }
  }
}
