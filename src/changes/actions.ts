/**
 * The changes `plan_change` supports: a closed list, each with a fixed mutation.
 * The model chooses an action and its values; it never writes a mutation itself.
 */
import { z } from "zod";
import type { NbiClient } from "../nbi/client.js";
import {
  MAX_ROWS,
  planRemoveL2,
  planRows,
  removeL2Schema,
  rowSchema,
  runSteps,
} from "./service-definitions.js";

const mac = z
  .string()
  .regex(/^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i, "expected a MAC like 00:00:5E:00:53:01");
const group = z.string().min(1).max(255).describe("End-system group of type MAC");
const ips = z
  .array(z.union([z.ipv4(), z.ipv6()]))
  .min(1)
  .max(20)
  .describe("IP addresses of managed devices");
const definition = z.string().min(1).max(255).describe("Name of the Service Definition");
const application = z
  .string()
  .min(1)
  .max(255)
  .optional()
  .describe("Name of the service application; only needed if several of them contain the VLAN");
const vid = z.number().int().min(1).max(4094).describe("VLAN ID");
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
  z.strictObject({
    action: z.literal("remove_vlan_from_service_definition"),
    definition,
    application,
    vid,
  }),
  removeL2Schema,
  z.strictObject({
    action: z.literal("add_service_definition_rows"),
    rows: z
      .array(rowSchema)
      .min(1)
      .max(MAX_ROWS)
      .describe(
        "One row per L2 service. Creates the definition, application, VLAN and L2 service " +
          "that are missing and fixes names that differ. Removes nothing.",
      ),
  }),
  z.strictObject({
    action: z.literal("add_vlan_to_service_definition"),
    definition,
    application: application.describe("Name of the service application the VLAN goes into"),
    vid,
    name: z.string().min(1).max(255).describe("Name of the new VLAN"),
  }),
]);

export type Change = z.infer<typeof changeSchema>;

/** A change that has been checked against the instance and is ready to be sent. */
export interface PreparedChange {
  summary: string;
  warnings: string[];
  /** State read before the change, shown to the user. */
  current: unknown;
  mutation: string;
  variables: Record<string, unknown>;
  /** Where the mutation's `{ status message … }` is in the response. */
  resultPath: [area: string, field: string];
  /** Several steps instead of one mutation (ids are known only after earlier steps). */
  run?: (client: NbiClient) => Promise<{ status: string; message: string; results: unknown }>;
  /** Said after a successful apply, e.g. what still has to be done by hand. */
  followUp?: string;
  /** Written by the model, not built from the closed list: checked again at apply time. */
  custom?: boolean;
}

export class ChangeRefused extends Error {
  override name = "ChangeRefused";
}

const OUTPUT = "status message errorCode";

/** Stated by the maintainer (2026-12-22): the change lives in the XIQ-SE database only. */
const SERVICE_DEFINITION_NOTE =
  "This changes the Service Definition in the XIQ-SE database only, not the switches. " +
  "An administrator must push it to the switches in the XIQ-SE GUI (Configure Device menu).";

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

const SERVICE_DEFINITIONS_QUERY =
  "query PlanServiceDefinitions { network { allServiceDefinitions { definitionId definitionName status message " +
  "serviceApplicationConfig { dbId name serviceVlanData { vlanId name vrfId } " +
  "fabricLocalL2ServiceData { name vlanId isid } } } } }";

interface ServiceApplicationState {
  dbId: number | string | null;
  name: string | null;
  serviceVlanData: { vlanId: number | null; name: string | null; vrfId: number | null }[] | null;
  fabricLocalL2ServiceData:
    { name: string | null; vlanId: number | null; isid: number | null }[] | null;
}

interface ServiceDefinitionState {
  network: {
    allServiceDefinitions:
      | ({
          definitionId: number | string | null;
          definitionName: string | null;
          status: string | null;
          message: string | null;
          serviceApplicationConfig: (ServiceApplicationState | null)[] | null;
        } | null)[]
      | null;
  };
}

/**
 * Find the Service Definition and the service application that holds (or, for an add,
 * will hold) the VLAN, and describe both. Refuses anything ambiguous.
 */
async function serviceDefinitionState(
  client: NbiClient,
  change: { definition: string; application?: string; vid: number },
  mode: "remove" | "add",
) {
  const data = await client.query<ServiceDefinitionState>(SERVICE_DEFINITIONS_QUERY);
  const found = (data.network.allServiceDefinitions ?? []).filter(
    (d) => d?.definitionName === change.definition,
  );
  const [def, ...extra] = found;
  if (!def) throw new ChangeRefused(`There is no Service Definition "${change.definition}".`);
  if (extra.length > 0) {
    throw new ChangeRefused(`More than one Service Definition is named "${change.definition}".`);
  }
  if (def.definitionId === null) {
    throw new ChangeRefused(`Service Definition "${change.definition}" has no id.`);
  }
  const apps = (def.serviceApplicationConfig ?? []).filter((a) => a !== null);
  const holders = apps.filter((a) =>
    (a.serviceVlanData ?? []).some((v) => v?.vlanId === change.vid),
  );
  const names = (list: ServiceApplicationState[]) => list.map((a) => `"${a.name}"`).join(", ");

  let app: ServiceApplicationState | undefined;
  if (change.application) {
    app = apps.find((a) => a.name === change.application);
    if (!app) {
      throw new ChangeRefused(
        `Service Definition "${change.definition}" has no service application ` +
          `"${change.application}". It has: ${names(apps) || "none"}.`,
      );
    }
  } else if (mode === "remove") {
    if (holders.length === 0) {
      throw new ChangeRefused(
        `No service application of "${change.definition}" has VLAN ${change.vid}.`,
      );
    }
    if (holders.length > 1) {
      throw new ChangeRefused(
        `VLAN ${change.vid} is in several service applications (${names(holders)}). Name one.`,
      );
    }
    app = holders[0];
  }
  if (!app || app.dbId === null) {
    throw new ChangeRefused("The service application could not be identified.");
  }
  const vlans = (app.serviceVlanData ?? []).flatMap((v) => (v ? [v] : []));
  const present = vlans.find((v) => v.vlanId === change.vid);
  if (mode === "remove" && !present) {
    throw new ChangeRefused(
      `Service application "${app.name}" of "${change.definition}" has no VLAN ${change.vid}.`,
    );
  }
  if (mode === "add" && present) {
    throw new ChangeRefused(
      `VLAN ${change.vid} is already in service application "${app.name}" of "${change.definition}".`,
    );
  }
  const services = (app.fabricLocalL2ServiceData ?? []).flatMap((s) =>
    s && s.vlanId === change.vid ? [s] : [],
  );
  return {
    definitionId: def.definitionId,
    appId: app.dbId,
    current: {
      definition: change.definition,
      application: app.name,
      vlans: vlans.map((v) => ({ vid: v.vlanId, name: v.name })),
      servicesUsingVlan: services.map((s) => ({ name: s.name, isid: s.isid })),
    },
    present,
    services,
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
        warnings: downWarnings(devices),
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
    case "remove_vlan_from_service_definition": {
      const state = await serviceDefinitionState(client, change, "remove");
      const label = `VLAN ${change.vid} (${state.present?.name ?? "unnamed"})`;
      // The lab (26.11) removes the VLAN and leaves its L2 services behind, so refuse.
      if (state.services.length > 0) {
        throw new ChangeRefused(
          `${label} is still used by L2 service(s) ${state.services.map((s) => `"${s.name}"`).join(", ")}. ` +
            "XIQ-SE would remove the VLAN and leave them pointing at nothing. Remove the service first with remove_l2_service_from_service_definition.",
        );
      }
      const warnings = [SERVICE_DEFINITION_NOTE];
      return {
        summary: `Remove ${label} from service application "${state.current.application}" of Service Definition "${change.definition}".`,
        warnings,
        current: state.current,
        mutation: `mutation RemoveServiceVlan($input: ServiceDefinitionMutationInput!) { network { updateServiceDefinition(input: $input) { ${OUTPUT} } } }`,
        variables: {
          input: {
            definitionId: state.definitionId,
            serviceApplicationConfig: {
              mutationType: "UPDATE",
              applications: [
                {
                  id: state.appId,
                  vlanConfig: { mutationType: "REMOVE", vlans: [{ vid: change.vid }] },
                },
              ],
            },
          },
        },
        followUp: SERVICE_DEFINITION_NOTE,
        resultPath: ["network", "updateServiceDefinition"],
      };
    }
    case "add_vlan_to_service_definition": {
      const state = await serviceDefinitionState(client, change, "add");
      return {
        summary: `Add VLAN ${change.vid} (${change.name}) to service application "${state.current.application}" of Service Definition "${change.definition}".`,
        warnings: [SERVICE_DEFINITION_NOTE],
        current: state.current,
        mutation: `mutation AddServiceVlan($input: ServiceDefinitionMutationInput!) { network { updateServiceDefinition(input: $input) { ${OUTPUT} } } }`,
        variables: {
          input: {
            definitionId: state.definitionId,
            serviceApplicationConfig: {
              mutationType: "UPDATE",
              applications: [
                {
                  id: state.appId,
                  vlanConfig: {
                    mutationType: "ADD",
                    vlans: [{ vid: change.vid, name: change.name }],
                  },
                },
              ],
            },
          },
        },
        followUp: SERVICE_DEFINITION_NOTE,
        resultPath: ["network", "updateServiceDefinition"],
      };
    }
    case "remove_l2_service_from_service_definition": {
      const plan = await planRemoveL2(client, change);
      return {
        summary: `Remove the L2 service with I-SID ${change.isid}${change.removeVlan ? " and its VLAN" : ""} from Service Definition "${change.definition}".`,
        warnings: [...plan.warnings, SERVICE_DEFINITION_NOTE],
        current: { steps: plan.descriptions },
        mutation: `Steps, run in this order and stopped at the first failure:\n${plan.descriptions.map((d, i) => `${i + 1}. ${d}`).join("\n")}`,
        variables: { change },
        resultPath: ["network", "updateServiceDefinition"],
        followUp: SERVICE_DEFINITION_NOTE,
        run: (c) => runSteps(c, plan.steps),
      };
    }
    case "add_service_definition_rows": {
      const plan = await planRows(client, change.rows);
      return {
        summary: `Add ${change.rows.length} row(s) to Service Definitions in ${plan.steps.length} step(s) (${plan.skipped} already match).`,
        warnings: [...plan.warnings, SERVICE_DEFINITION_NOTE],
        current: { steps: plan.descriptions, alreadyMatching: plan.skipped },
        mutation: `Steps, run in this order and stopped at the first failure:\n${plan.descriptions.map((d, i) => `${i + 1}. ${d}`).join("\n")}`,
        variables: { rows: change.rows },
        resultPath: ["network", "updateServiceDefinition"],
        followUp: SERVICE_DEFINITION_NOTE,
        run: (c) => runSteps(c, plan.steps),
      };
    }
  }
}
