/**
 * The changes to Service Definitions: add or remove a VLAN, remove an L2 service, and add
 * from a list of rows (definition, application, VLAN, L2 service).
 *
 * For the rows, XIQ-SE learns the id of a new definition or application only after creating it, so this
 * cannot be one mutation: the plan lists the steps, and `apply_change` runs them in order
 * and stops at the first failure. Nothing is ever removed, and entries that already match
 * are skipped, so planning again after a failure continues where it stopped.
 */
import { z } from "zod";
import type { NbiClient } from "../nbi/client.js";
import { ChangeRefused, OUTPUT, type PreparedChange } from "./plans.js";

const name = z.string().trim().min(1).max(255);

const rowSchema = z.strictObject({
  definition: name.describe("Name of the Service Definition (created if missing)"),
  application: name.describe("Name of the service application (created if missing)"),
  vid: z.number().int().min(1).max(4094).describe("VLAN ID"),
  vlanName: name.describe("Name of the VLAN"),
  isid: z.number().int().min(1).max(16_777_215).describe("I-SID of the L2 service"),
  serviceName: name.describe("Name of the L2 service"),
});

type Row = z.infer<typeof rowSchema>;

const MAX_ROWS = 100;

type Id = number | string;

type Step =
  | {
      kind: "l2_remove";
      definition: string;
      application: string;
      isid: number;
      name: string;
      vid: number;
      dbId: Id;
    }
  | { kind: "vlan_remove"; definition: string; application: string; vid: number; name: string }
  | { kind: "create_definition"; definition: string }
  | { kind: "add_application"; definition: string; application: string }
  | {
      kind: "vlan";
      mode: "ADD" | "UPDATE";
      definition: string;
      application: string;
      vid: number;
      name: string;
    }
  | {
      kind: "l2";
      mode: "ADD" | "UPDATE";
      definition: string;
      application: string;
      isid: number;
      name: string;
      vid: number;
      /** Database id of the existing service, for UPDATE. */
      dbId?: Id;
    };

const QUERY =
  "query PlanServiceRows { network { allServiceDefinitions { definitionId definitionName " +
  "serviceApplicationConfig { dbId name serviceVlanData { vlanId name } " +
  "fabricLocalL2ServiceData { dbId name vlanId isid } } } } }";

interface State {
  network: {
    allServiceDefinitions:
      | ({
          definitionId: Id | null;
          definitionName: string | null;
          serviceApplicationConfig:
            | ({
                dbId: Id | null;
                name: string | null;
                serviceVlanData: ({ vlanId: number | null; name: string | null } | null)[] | null;
                fabricLocalL2ServiceData:
                  | ({
                      dbId: Id | null;
                      name: string | null;
                      vlanId: number | null;
                      isid: number | null;
                    } | null)[]
                  | null;
              } | null)[]
            | null;
        } | null)[]
      | null;
  };
}

type Definition = NonNullable<NonNullable<State["network"]["allServiceDefinitions"]>[number]>;
type Application = NonNullable<NonNullable<Definition["serviceApplicationConfig"]>[number]>;

async function readDefinitions(client: NbiClient): Promise<Definition[]> {
  const data = await client.query<State>(QUERY);
  return (data.network.allServiceDefinitions ?? []).filter((d) => d !== null);
}

function findDefinition(definitions: Definition[], wanted: string): Definition | undefined {
  const found = definitions.filter((d) => d.definitionName === wanted);
  if (found.length > 1)
    throw new ChangeRefused(`More than one Service Definition is named "${wanted}".`);
  return found[0];
}

function applicationsOf(definition: Definition | undefined): Application[] {
  return (definition?.serviceApplicationConfig ?? []).filter((a) => a !== null);
}

function describe(step: Step): string {
  switch (step.kind) {
    case "l2_remove":
      return `Remove L2 service "${step.name}" (I-SID ${step.isid}, VLAN ${step.vid}) from "${step.definition}" / "${step.application}".`;
    case "vlan_remove":
      return `Remove VLAN ${step.vid} ("${step.name}") from "${step.definition}" / "${step.application}".`;
    case "create_definition":
      return `Create Service Definition "${step.definition}".`;
    case "add_application":
      return `Add service application "${step.application}" to "${step.definition}".`;
    case "vlan":
      return `${step.mode === "ADD" ? "Add" : "Rename"} VLAN ${step.vid} as "${step.name}" in "${step.definition}" / "${step.application}".`;
    case "l2":
      return `${step.mode === "ADD" ? "Add" : "Update"} L2 service "${step.name}" (I-SID ${step.isid}, VLAN ${step.vid}) in "${step.definition}" / "${step.application}".`;
  }
}

/** Compare the rows with the instance and list what has to be done. Changes nothing. */
async function planRows(client: NbiClient, rows: Row[]) {
  const definitions = await readDefinitions(client);
  const warnings: string[] = [];
  const vlanSteps: Step[] = [];
  const l2Steps: Step[] = [];
  const structure: Step[] = [];
  let skipped = 0;

  // The same VLAN or I-SID twice in one application must agree, or the result depends on the order.
  const seenVlan = new Map<string, string>();
  const seenIsid = new Map<string, string>();

  for (const row of rows) {
    const where = `${row.definition}\u0000${row.application}`;
    const vlanKey = `${where}\u0000${row.vid}`;
    const isidKey = `${where}\u0000${row.isid}`;
    const vlanLabel = `${row.vid}:${row.vlanName}`;
    const isidLabel = `${row.vid}:${row.serviceName}`;
    const earlierVlan = seenVlan.get(vlanKey);
    const earlierIsid = seenIsid.get(isidKey);
    if (earlierVlan !== undefined && earlierVlan !== vlanLabel) {
      throw new ChangeRefused(
        `VLAN ${row.vid} is given two different names for "${row.application}".`,
      );
    }
    if (earlierIsid !== undefined && earlierIsid !== isidLabel) {
      throw new ChangeRefused(
        `I-SID ${row.isid} is given two different services for "${row.application}".`,
      );
    }
    seenVlan.set(vlanKey, vlanLabel);
    seenIsid.set(isidKey, isidLabel);

    const definition = findDefinition(definitions, row.definition);
    if (!definition) {
      structure.push({ kind: "create_definition", definition: row.definition });
    }
    const application = applicationsOf(definition).find((a) => a.name === row.application);
    if (!application) {
      structure.push({
        kind: "add_application",
        definition: row.definition,
        application: row.application,
      });
    }

    const vlans = (application?.serviceVlanData ?? []).filter((v) => v !== null);
    const vlan = vlans.find((v) => v.vlanId === row.vid);
    const common = { definition: row.definition, application: row.application };
    if (!vlan) {
      vlanSteps.push({ kind: "vlan", mode: "ADD", ...common, vid: row.vid, name: row.vlanName });
    } else if (vlan.name !== row.vlanName) {
      vlanSteps.push({ kind: "vlan", mode: "UPDATE", ...common, vid: row.vid, name: row.vlanName });
      warnings.push(`VLAN ${row.vid} is named "${vlan.name}" now and will be renamed.`);
    } else {
      skipped += 1;
    }

    const services = (application?.fabricLocalL2ServiceData ?? []).filter((l) => l !== null);
    const service = services.find((l) => l.isid === row.isid);
    if (!service) {
      l2Steps.push({
        kind: "l2",
        mode: "ADD",
        ...common,
        isid: row.isid,
        name: row.serviceName,
        vid: row.vid,
      });
    } else if (service.name !== row.serviceName || service.vlanId !== row.vid) {
      if (service.dbId === null) {
        throw new ChangeRefused(
          `L2 service with I-SID ${row.isid} has no id, so it cannot be updated.`,
        );
      }
      l2Steps.push({
        kind: "l2",
        mode: "UPDATE",
        ...common,
        isid: row.isid,
        name: row.serviceName,
        vid: row.vid,
        dbId: service.dbId,
      });
      warnings.push(
        `I-SID ${row.isid} is "${service.name}" on VLAN ${service.vlanId} now and will change.`,
      );
    } else {
      skipped += 1;
    }
  }

  // Structure first (ids come from it), then all VLANs, then the L2 services that use them.
  // Rows that share an entry produce the same step; the Map keeps one, in first-seen order.
  const all = [...structure, ...vlanSteps, ...l2Steps];
  const steps = [...new Map(all.map((s) => [JSON.stringify(s), s])).values()];
  if (steps.length === 0) {
    throw new ChangeRefused("Everything in the rows already exists; there is nothing to change.");
  }
  return { steps, skipped, warnings, descriptions: steps.map(describe) };
}

const removeL2Schema = z.strictObject({
  action: z.literal("remove_l2_service_from_service_definition"),
  definition: name.describe("Name of the Service Definition"),
  application: name.optional().describe("Needed only if several applications have this I-SID"),
  isid: z.number().int().min(1).max(16_777_215).describe("I-SID of the L2 service to remove"),
  removeVlan: z
    .boolean()
    .optional()
    .describe("Also remove the service's VLAN (refused if another L2 service uses it)"),
});

/** Remove one L2 service, and with `removeVlan` its VLAN after it. */
async function planRemoveL2(client: NbiClient, change: z.infer<typeof removeL2Schema>) {
  const definitions = await readDefinitions(client);
  const found = findDefinition(definitions, change.definition);
  if (!found) throw new ChangeRefused(`There is no Service Definition "${change.definition}".`);
  const holders = applicationsOf(found).filter(
    (a) =>
      (change.application === undefined || a.name === change.application) &&
      (a.fabricLocalL2ServiceData ?? []).some((l) => l?.isid === change.isid),
  );
  if (holders.length === 0) {
    throw new ChangeRefused(`No L2 service with I-SID ${change.isid} in "${change.definition}".`);
  }
  if (holders.length > 1) {
    throw new ChangeRefused(`I-SID ${change.isid} is in several applications. Name one.`);
  }
  const app = holders[0] as Application;
  const services = (app.fabricLocalL2ServiceData ?? []).filter((l) => l !== null);
  const service = services.find((l) => l.isid === change.isid);
  if (!service || service.dbId === null || service.vlanId === null) {
    throw new ChangeRefused(`The L2 service with I-SID ${change.isid} cannot be identified.`);
  }
  const common = { definition: change.definition, application: app.name ?? "" };
  const steps: Step[] = [
    {
      kind: "l2_remove",
      ...common,
      isid: change.isid,
      name: service.name ?? "",
      vid: service.vlanId,
      dbId: service.dbId,
    },
  ];
  const warnings: string[] = [];
  if (change.removeVlan) {
    const vid = service.vlanId;
    if (vid === 1)
      throw new ChangeRefused("VLAN 1 is the default VLAN of the application; it is not removed.");
    const others = services.filter((l) => l.vlanId === vid && l.isid !== change.isid);
    if (others.length > 0) {
      throw new ChangeRefused(
        `VLAN ${vid} is also used by L2 service(s) ${others.map((l) => `"${l.name}"`).join(", ")}; it is not removed.`,
      );
    }
    const vlan = (app.serviceVlanData ?? []).find((v) => v?.vlanId === vid);
    if (vlan) steps.push({ kind: "vlan_remove", ...common, vid, name: vlan.name ?? "" });
    else warnings.push(`VLAN ${vid} is not in the application, so only the service is removed.`);
  }
  return { steps, warnings, descriptions: steps.map(describe) };
}

const CREATE =
  "mutation CreateServiceDefinition($input: ServiceDefinitionMutationInput!) { network { createServiceDefinition(input: $input) { status message } } }";
const UPDATE =
  "mutation UpdateServiceDefinition($input: ServiceDefinitionMutationInput!) { network { updateServiceDefinition(input: $input) { status message } } }";

interface Output {
  status?: string | null;
  message?: string | null;
}

/** The input of `updateServiceDefinition` that changes one service application. */
function updateApplication(definitionId: Id, applicationId: Id | undefined, change: object) {
  return {
    definitionId,
    serviceApplicationConfig: {
      mutationType: "UPDATE",
      applications: [{ id: applicationId, ...change }],
    },
  };
}

/** Run the steps in order; stop at the first one that fails. */
async function runSteps(client: NbiClient, steps: Step[]) {
  const ids = new Map<string, { definitionId: Id; applicationId?: Id }>();
  const results: { step: string; status: string; message: string | null }[] = [];

  /** Ids are read after each creation, never guessed. */
  const lookup = async (definition: string, application?: string) => {
    const key = `${definition}\u0000${application ?? ""}`;
    const cached = ids.get(key);
    if (cached) return cached;
    const found = findDefinition(await readDefinitions(client), definition);
    if (found?.definitionId == null)
      throw new Error(`Service Definition "${definition}" was not found after creating it.`);
    const entry: { definitionId: Id; applicationId?: Id } = { definitionId: found.definitionId };
    if (application !== undefined) {
      const app = applicationsOf(found).find((a) => a.name === application);
      if (app?.dbId == null)
        throw new Error(`Service application "${application}" was not found after adding it.`);
      entry.applicationId = app.dbId;
    }
    ids.set(key, entry);
    return entry;
  };

  const send = async (
    document: string,
    input: unknown,
    path: "createServiceDefinition" | "updateServiceDefinition",
  ) => {
    const data = await client.query<{ network: Record<string, Output | null> }>(document, {
      input,
    });
    return data.network[path] ?? { status: "no result", message: null };
  };

  /** The id of an L2 service changes when its VLAN is renamed (seen on 26.11), so read it again. */
  const currentServiceId = async (step: Step & { kind: "l2" | "l2_remove" }) => {
    const found = findDefinition(await readDefinitions(client), step.definition);
    const app = applicationsOf(found).find((a) => a.name === step.application);
    const service = (app?.fabricLocalL2ServiceData ?? []).find((l) => l?.isid === step.isid);
    return service?.dbId ?? step.dbId;
  };

  for (const step of steps) {
    let output: Output;
    try {
      switch (step.kind) {
        case "l2_remove":
        case "vlan_remove": {
          const { definitionId, applicationId } = await lookup(step.definition, step.application);
          const change =
            step.kind === "l2_remove"
              ? {
                  l2ServiceConfig: {
                    mutationType: "REMOVE",
                    l2Services: [{ id: await currentServiceId(step) }],
                  },
                }
              : { vlanConfig: { mutationType: "REMOVE", vlans: [{ vid: step.vid }] } };
          output = await send(
            UPDATE,
            updateApplication(definitionId, applicationId, change),
            "updateServiceDefinition",
          );
          break;
        }
        case "create_definition":
          output = await send(
            CREATE,
            { definitionName: step.definition },
            "createServiceDefinition",
          );
          break;
        case "add_application": {
          const { definitionId } = await lookup(step.definition);
          output = await send(
            UPDATE,
            {
              definitionId,
              serviceApplicationConfig: {
                mutationType: "ADD",
                applications: [{ name: step.application }],
              },
            },
            "updateServiceDefinition",
          );
          break;
        }
        case "vlan": {
          const { definitionId, applicationId } = await lookup(step.definition, step.application);
          output = await send(
            UPDATE,
            updateApplication(definitionId, applicationId, {
              vlanConfig: {
                mutationType: step.mode,
                vlans: [
                  {
                    vid: step.vid,
                    name: step.name,
                    // A new VLAN gets no VRF. An UPDATE must not send it: -1 unbinds the
                    // VLAN from its VRF, while leaving it out keeps the binding (26.11 lab).
                    ...(step.mode === "ADD" ? { vrfId: -1 } : {}),
                  },
                ],
              },
            }),
            "updateServiceDefinition",
          );
          break;
        }
        case "l2": {
          const { definitionId, applicationId } = await lookup(step.definition, step.application);
          const service = {
            name: step.name,
            vlanId: step.vid,
            isId: step.isid,
            ...(step.mode === "UPDATE" ? { id: await currentServiceId(step) } : {}),
          };
          output = await send(
            UPDATE,
            updateApplication(definitionId, applicationId, {
              l2ServiceConfig: { mutationType: step.mode, l2Services: [service] },
            }),
            "updateServiceDefinition",
          );
          break;
        }
      }
    } catch (err) {
      // E.g. a timeout: the step may or may not have happened.
      output = { status: "UNKNOWN", message: (err as Error).message };
    }
    results.push({
      step: describe(step),
      status: output.status ?? "no result",
      message: output.message ?? null,
    });
    if (output.status !== "SUCCESS") {
      const done = results.length - 1;
      return {
        status: done === 0 ? "ERROR" : "MIXED_RESULTS",
        message:
          `Step ${results.length} of ${steps.length} failed (${output.status}: ${output.message ?? ""}). ` +
          `${done} step(s) before it were applied and the rest were not run. ` +
          "Plan the same rows again: entries that exist are skipped.",
        results,
      };
    }
  }
  return { status: "SUCCESS", message: `${steps.length} step(s) applied.`, results };
}

const definition = name.describe("Name of the Service Definition");
const application = name
  .optional()
  .describe("Name of the service application; only needed if several of them contain the VLAN");
const vid = z.number().int().min(1).max(4094).describe("VLAN ID");

/** The Service Definition actions of `plan_change`. */
export const serviceChangeSchemas = [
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
    name: name.describe("Name of the new VLAN"),
  }),
] as const;

type ServiceChange = z.infer<(typeof serviceChangeSchemas)[number]>;

/** Stated by the maintainer (2026-12-22): the change lives in the XIQ-SE database only. */
const SERVICE_DEFINITION_NOTE =
  "This changes the Service Definition in the XIQ-SE database only, not the switches. " +
  "An administrator must push it to the switches in the XIQ-SE GUI (Configure Device menu).";

/**
 * Find the Service Definition and the service application that holds (or, for an add,
 * will hold) the VLAN, and describe both. Refuses anything ambiguous.
 */
async function vlanState(
  client: NbiClient,
  change: { definition: string; application?: string; vid: number },
  mode: "remove" | "add",
) {
  const def = findDefinition(await readDefinitions(client), change.definition);
  if (!def) throw new ChangeRefused(`There is no Service Definition "${change.definition}".`);
  if (def.definitionId === null) {
    throw new ChangeRefused(`Service Definition "${change.definition}" has no id.`);
  }
  const apps = applicationsOf(def);
  const holders = apps.filter((a) =>
    (a.serviceVlanData ?? []).some((v) => v?.vlanId === change.vid),
  );
  const names = (list: Application[]) => list.map((a) => `"${a.name}"`).join(", ");

  let app: Application | undefined;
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

/** One `updateServiceDefinition` mutation that adds or removes a VLAN. */
function vlanChange(
  operationName: string,
  summary: string,
  state: Awaited<ReturnType<typeof vlanState>>,
  vlanConfig: object,
): PreparedChange {
  return {
    summary,
    warnings: [SERVICE_DEFINITION_NOTE],
    current: state.current,
    mutation: `mutation ${operationName}($input: ServiceDefinitionMutationInput!) { network { updateServiceDefinition(input: $input) { ${OUTPUT} } } }`,
    variables: { input: updateApplication(state.definitionId, state.appId, { vlanConfig }) },
    followUp: SERVICE_DEFINITION_NOTE,
    resultPath: ["network", "updateServiceDefinition"],
  };
}

/** A change made of steps: the plan lists them and `apply_change` runs them. */
function stepChange(
  summary: string,
  plan: { steps: Step[]; warnings: string[]; descriptions: string[] },
  current: object,
  variables: Record<string, unknown>,
): PreparedChange {
  const list = plan.descriptions.map((d, i) => `${i + 1}. ${d}`).join("\n");
  return {
    summary,
    warnings: [...plan.warnings, SERVICE_DEFINITION_NOTE],
    current: { steps: plan.descriptions, ...current },
    mutation: `Steps, run in this order and stopped at the first failure:\n${list}`,
    variables,
    resultPath: ["network", "updateServiceDefinition"],
    followUp: SERVICE_DEFINITION_NOTE,
    run: (client) => runSteps(client, plan.steps),
  };
}

/** Read the current state and build the change. Changes nothing. */
export async function prepareServiceChange(
  client: NbiClient,
  change: ServiceChange,
): Promise<PreparedChange> {
  switch (change.action) {
    case "remove_vlan_from_service_definition": {
      const state = await vlanState(client, change, "remove");
      const label = `VLAN ${change.vid} (${state.present?.name ?? "unnamed"})`;
      // The lab (26.11) removes the VLAN and leaves its L2 services behind, so refuse.
      if (state.services.length > 0) {
        throw new ChangeRefused(
          `${label} is still used by L2 service(s) ${state.services.map((s) => `"${s.name}"`).join(", ")}. ` +
            "XIQ-SE would remove the VLAN and leave them pointing at nothing. Remove the service first with remove_l2_service_from_service_definition.",
        );
      }
      return vlanChange(
        "RemoveServiceVlan",
        `Remove ${label} from service application "${state.current.application}" of Service Definition "${change.definition}".`,
        state,
        { mutationType: "REMOVE", vlans: [{ vid: change.vid }] },
      );
    }
    case "add_vlan_to_service_definition": {
      const state = await vlanState(client, change, "add");
      return vlanChange(
        "AddServiceVlan",
        `Add VLAN ${change.vid} (${change.name}) to service application "${state.current.application}" of Service Definition "${change.definition}".`,
        state,
        { mutationType: "ADD", vlans: [{ vid: change.vid, name: change.name }] },
      );
    }
    case "remove_l2_service_from_service_definition": {
      const plan = await planRemoveL2(client, change);
      return stepChange(
        `Remove the L2 service with I-SID ${change.isid}${change.removeVlan ? " and its VLAN" : ""} from Service Definition "${change.definition}".`,
        plan,
        {},
        { change },
      );
    }
    case "add_service_definition_rows": {
      const plan = await planRows(client, change.rows);
      return stepChange(
        `Add ${change.rows.length} row(s) to Service Definitions in ${plan.steps.length} step(s) (${plan.skipped} already match).`,
        plan,
        { alreadyMatching: plan.skipped },
        { rows: change.rows },
      );
    }
  }
}
