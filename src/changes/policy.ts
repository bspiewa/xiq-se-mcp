/**
 * Create a policy domain, and add or modify its VLANs, services, rules and roles.
 *
 * A policy domain is edited like a file in an editor: `openDomain` loads it into a
 * memory cache on the XIQ-SE server, the `mutate…` operations change that copy, and
 * `saveDomain` writes it to the database. So one plan is applied with one save: if
 * anything fails before it, the copy is discarded and nothing is saved. Creating the
 * domain itself is the exception, XIQ-SE writes that at once.
 *
 * Nothing is removed or enforced, and no list is ever replaced (only `add…` forms).
 */
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { NbiClient } from "../nbi/client.js";
import { ChangeRefused, type PreparedChange } from "./plans.js";

const name = z.string().trim().min(1).max(64);
const description = z.string().max(255).optional();
const vid = z.number().int().min(1).max(4094);
const text = z.string().trim().min(1).max(64);

const access = z
  .union([z.enum(["permit", "deny", "none"]), vid])
  .optional()
  .describe('VLAN action: "permit", "deny", "none" or the VLAN ID to contain to');
const cos = name.optional().describe("Name of a class of service that exists in the domain");
const direction = z.enum(["source", "destination", "bilateral"]);

const traffic = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("ethertype"), value: text }),
  z.strictObject({ type: z.literal("ip_protocol"), value: text }),
  z.strictObject({ type: z.literal("ip_address"), direction, address: text }),
  z.strictObject({ type: z.literal("mac_address"), direction, address: text }),
  z.strictObject({
    type: z.literal("tcp_udp"),
    protocol: z.enum(["tcp", "udp"]),
    direction,
    port: text.describe("Port number or well-known name"),
    portHigh: text.optional().describe("Upper end of a port range"),
    address: text.optional(),
  }),
  z.strictObject({ type: z.literal("icmp"), icmpType: text, code: text.optional() }),
  z.strictObject({ type: z.literal("vlan_id"), vid }),
  z.strictObject({ type: z.literal("priority"), value: z.number().int().min(0).max(7) }),
  z.strictObject({
    type: z.literal("ip_tos"),
    value: text,
    mask: z.number().int().min(1).max(8).optional(),
  }),
]);

const ruleSchema = z.strictObject({
  name,
  description,
  traffic: traffic.optional().describe("What the rule matches; required for a new rule"),
  vlan: access,
  cos,
});

export const policyChangeSchema = z.strictObject({
  action: z.literal("edit_policy_domain"),
  domain: name.describe("Name of the policy domain"),
  createDomain: z
    .boolean()
    .optional()
    .describe("Create the domain first; refused if a domain of that name exists"),
  vlans: z.array(z.strictObject({ vid, name })).max(50).optional(),
  services: z
    .array(z.strictObject({ name, rules: z.array(ruleSchema).max(50).optional() }))
    .max(20)
    .optional(),
  roles: z
    .array(
      z.strictObject({
        name,
        description,
        vlan: access.describe(
          'Default VLAN action of the role: "permit", "deny", "none" or a VLAN ID',
        ),
        cos,
        addServices: z.array(name).max(50).optional().describe("Services to add to the role"),
      }),
    )
    .max(20)
    .optional(),
});

type PolicyChange = z.infer<typeof policyChangeSchema>;
type Traffic = z.infer<typeof traffic>;
type Access = z.infer<typeof access>;

// Current state of a domain.

interface Named {
  name: string;
}

interface Rule {
  name: string;
  description: string | null;
  type: string | null;
  vlan: { vid: number | null } | null;
  cos: Named | null;
  trafDesc: { trafDescTypeStr: string | null; trafDescValueStr: string | null } | null;
}

interface Service {
  name: string;
  global: boolean | null;
  auto: boolean | null;
  rules: Rule[] | null;
}

interface Role {
  name: string;
  description: string | null;
  vlan: { vid: number | null } | null;
  cos: Named | null;
  services: { name: string; global: boolean | null }[] | null;
}

interface DomainState {
  vlans: { vid: number; name: string }[];
  services: Service[];
  roles: Role[];
  cos: Named[];
  lockedBy: string | null;
}

interface LockInfo {
  domainLocked?: boolean | null;
  domainLockedByMe?: boolean | null;
  domainLockedBy?: string | null;
}

interface Answer<T> {
  status?: string | null;
  message?: string | null;
  data?: T | null;
  result?: (LockInfo & { isSuccess?: boolean | null; msg?: string | null }) | null;
}

const LOCK = "result { domainLocked domainLockedByMe domainLockedBy }";
const STATE_QUERY =
  "query PlanPolicyDomain($input: PolicyDomainListDataInput!) { policy { " +
  "vlans(input: $input) { status message data { vid name } } " +
  "cosList(input: $input) { status message data { name } } " +
  "services(input: $input) { status message data { name global auto rules { " +
  "name description type vlan { vid } cos { name } trafDesc { trafDescTypeStr trafDescValueStr } } } } " +
  `roles(input: $input) { status message ${LOCK} data { name description vlan { vid } cos { name } ` +
  "services { name global } } } } }";
const NAMES_QUERY = "query PlanPolicyDomainNames { policy { domainNames } }";

const EMPTY: DomainState = { vlans: [], services: [], roles: [], cos: [], lockedBy: null };

function lockHolder(lock: LockInfo | null | undefined): string | null {
  return lock?.domainLocked && !lock.domainLockedByMe
    ? (lock.domainLockedBy ?? "another client")
    : null;
}

/** `fromDatabase: true` reads what is saved, without using the server's cached copy. */
async function readState(
  client: NbiClient,
  domain: string,
  fromDatabase: boolean,
): Promise<DomainState> {
  const data = await client.query<{
    policy: {
      vlans: Answer<DomainState["vlans"]>;
      cosList: Answer<Named[]>;
      services: Answer<Service[]>;
      roles: Answer<Role[]>;
    };
  }>(STATE_QUERY, { input: { domainName: domain, fromDatabase } });
  const read = <T>(answer: Answer<T[]>, what: string): T[] => {
    if (answer.status === "ERROR") {
      throw new ChangeRefused(`Reading the ${what} of "${domain}" failed: ${answer.message ?? ""}`);
    }
    return answer.data ?? [];
  };
  const { vlans, cosList, services, roles } = data.policy;
  return {
    vlans: read(vlans, "VLANs"),
    cos: read(cosList, "classes of service"),
    services: read(services, "services"),
    roles: read(roles, "roles"),
    lockedBy: lockHolder(roles.result),
  };
}

async function domainExists(client: NbiClient, domain: string): Promise<boolean> {
  const data = await client.query<{ policy: { domainNames: (string | null)[] | null } }>(
    NAMES_QUERY,
  );
  const wanted = domain.toLowerCase();
  return (data.policy.domainNames ?? []).some((n) => n?.toLowerCase() === wanted);
}

// The steps that turn the current state into the requested one.

type Area = "mutateVlan" | "mutateService" | "mutateRule" | "mutateRole";

interface Step {
  operation: Area;
  text: string;
  input: Record<string, unknown>;
  /**
   * What the object XIQ-SE returns must look like, or the change is not what was asked.
   * A service MODIFY returns no object (26.11).
   */
  expect: { name?: string; vid?: number };
}

const INPUT_TYPE: Record<Area, string> = {
  mutateVlan: "VlanMutationConfigInput",
  mutateService: "ServiceMutationConfigInput",
  mutateRule: "RuleMutationConfigInput",
  mutateRole: "RoleMutationConfigInput",
};

/** XIQ-SE writes the VLAN action as a string: -1 none, 0 deny, 4095 permit, else a VLAN ID. */
function accessVid(value: Exclude<Access, undefined>): number {
  if (value === "none") return -1;
  if (value === "deny") return 0;
  if (value === "permit") return 4095;
  return value;
}

/** A saved "none" reads back as no VLAN; "deny" and "permit" as 0 and 4095 (26.11). */
function savedVid(vlan: { vid: number | null } | null): number {
  return vlan?.vid ?? -1;
}

function trafficInput(t: Traffic): Record<string, unknown> {
  const addrType = "direction" in t ? t.direction.toUpperCase() : undefined;
  switch (t.type) {
    case "ethertype":
      // Spelled like this in the XIQ-SE schema.
      return { etherytype: { value: t.value } };
    case "ip_protocol":
      return { ipProto: { value: t.value } };
    case "ip_address":
      return { ip: { addrType, value: t.address } };
    case "mac_address":
      return { mac: { addrType, value: t.address } };
    case "tcp_udp":
      return {
        tcpUdp: {
          // The schema's enum has `TDP` and `UDP`, no `TCP`.
          type: t.protocol === "tcp" ? "TDP" : "UDP",
          addrType,
          port: t.port,
          portHighVal: t.portHigh,
          ip: t.address,
        },
      };
    case "icmp":
      return { icmp: { type: t.icmpType, code: t.code } };
    case "vlan_id":
      return { vlan: { value: t.vid } };
    case "priority":
      return { priority: { value: t.value } };
    case "ip_tos":
      return { ipTos: { value: t.value, mask: t.mask } };
  }
}

function unique(values: (string | number)[], what: string): void {
  const seen = new Set<string | number>();
  for (const value of values) {
    if (seen.has(value)) throw new ChangeRefused(`${what} ${value} is listed twice.`);
    seen.add(value);
  }
}

/** Pure function: compare the request with the state. Refuses what cannot work. */
function buildSteps(change: PolicyChange, state: DomainState) {
  const { domain } = change;
  const vlans = change.vlans ?? [];
  const services = change.services ?? [];
  const roles = change.roles ?? [];
  unique(
    vlans.map((v) => v.vid),
    "VLAN",
  );
  unique(
    services.map((s) => s.name),
    "Service",
  );
  unique(
    roles.map((r) => r.name),
    "Role",
  );

  const steps: Step[] = [];
  const warnings: string[] = [];
  const newRules: { service: string; rule: string }[] = [];
  const current: { vlans: unknown[]; services: unknown[]; roles: unknown[] } = {
    vlans: [],
    services: [],
    roles: [],
  };
  const step = (
    operation: Area,
    label: string,
    input: Record<string, unknown>,
    expect: Step["expect"],
  ) => steps.push({ operation, text: label, input: { domainName: domain, ...input }, expect });

  const knownVids = new Set([...state.vlans.map((v) => v.vid), ...vlans.map((v) => v.vid)]);
  const checkAction = (value: Access, cosName: string | undefined, where: string) => {
    if (typeof value === "number" && !knownVids.has(value)) {
      throw new ChangeRefused(
        `${where}: VLAN ${value} is not in the domain; add it to "vlans" too.`,
      );
    }
    if (cosName !== undefined && !state.cos.some((c) => c.name === cosName)) {
      const known = state.cos.map((c) => `"${c.name}"`).join(", ");
      throw new ChangeRefused(
        `${where}: there is no class of service "${cosName}". ` +
          (known ? `The domain has: ${known}.` : "Create the domain first, then plan again."),
      );
    }
  };

  for (const vlan of vlans) {
    const found = state.vlans.find((v) => v.vid === vlan.vid);
    if (found) current.vlans.push(found);
    if (found?.name === vlan.name) continue;
    step(
      "mutateVlan",
      found
        ? `Rename VLAN ${vlan.vid} from "${found.name}" to "${vlan.name}".`
        : `Add VLAN ${vlan.vid} as "${vlan.name}".`,
      {
        mutationType: found ? "MODIFY" : "CREATE",
        dataIdentifier: vlan.vid,
        mutationData: { name: vlan.name },
      },
      { vid: vlan.vid, name: vlan.name },
    );
  }

  for (const service of services) {
    const found = state.services.find((s) => s.name === service.name);
    if (found?.global) {
      throw new ChangeRefused(
        `Service "${service.name}" is global (shared by all domains); change it in the XIQ-SE GUI.`,
      );
    }
    if (found?.auto) {
      throw new ChangeRefused(
        `Service "${service.name}" is automated; change it in the XIQ-SE GUI.`,
      );
    }
    if (found) current.services.push(found);
    // No description: 26.11 accepts one for a service and does not save it.
    if (!found) {
      step(
        "mutateService",
        `Create service "${service.name}".`,
        { mutationType: "CREATE", mutationData: { name: service.name } },
        { name: service.name },
      );
    }

    unique(
      (service.rules ?? []).map((r) => r.name),
      `In service "${service.name}", rule`,
    );
    const added: { name: string; [field: string]: unknown }[] = [];
    for (const rule of service.rules ?? []) {
      const where = `Rule "${rule.name}" of service "${service.name}"`;
      checkAction(rule.vlan, rule.cos, where);
      const old = (found?.rules ?? []).find((r) => r.name === rule.name);
      // -5 is "All Devices"; rules for one device type need the type to be identified.
      if (old && old.type !== null && old.type !== "-5") {
        throw new ChangeRefused(
          `${where} applies to one device type; change it in the XIQ-SE GUI.`,
        );
      }
      if (!old && !rule.traffic) {
        throw new ChangeRefused(`${where} is new, so it needs "traffic".`);
      }
      const same =
        old &&
        rule.traffic === undefined && // the saved form of traffic cannot be compared
        (rule.description === undefined || rule.description === (old.description ?? "")) &&
        (rule.vlan === undefined || accessVid(rule.vlan) === savedVid(old.vlan)) &&
        (rule.cos === undefined || rule.cos === old.cos?.name);
      if (same) continue;
      const data = {
        name: rule.name,
        description: rule.description,
        vlan: rule.vlan === undefined ? undefined : String(accessVid(rule.vlan)),
        cos: rule.cos,
        trafDesc: rule.traffic && trafficInput(rule.traffic),
      };
      if (!old) {
        added.push(data);
        continue;
      }
      step(
        "mutateRule",
        `Modify rule "${rule.name}" in service "${service.name}".`,
        {
          mutationType: "MODIFY",
          dataIdentifier: { service: service.name, name: rule.name, global: false },
          mutationData: data,
        },
        { name: rule.name },
      );
    }
    // `mutateRule` with CREATE fails on 26.11 (NullPointerException); `addRules` works.
    if (added.length > 0) {
      const names = added.map((r) => `"${r.name}"`).join(", ");
      step(
        "mutateService",
        `Add rule(s) ${names} to service "${service.name}".`,
        {
          mutationType: "MODIFY",
          dataIdentifier: { name: service.name, global: false },
          mutationData: { addRules: added },
        },
        {},
      );
      newRules.push(...added.map((r) => ({ service: service.name, rule: r.name })));
    }
  }

  const serviceRef = (wanted: string, role: string) => {
    const found = state.services.find((s) => s.name === wanted);
    if (!found && !services.some((s) => s.name === wanted)) {
      throw new ChangeRefused(
        `Role "${role}": there is no service "${wanted}"; add it to "services" too.`,
      );
    }
    return { name: wanted, global: found?.global ?? false };
  };

  for (const role of roles) {
    checkAction(role.vlan, role.cos, `Role "${role.name}"`);
    const found = state.roles.find((r) => r.name === role.name);
    if (found) current.roles.push(found);
    const has = new Set((found?.services ?? []).map((s) => s.name));
    const addServices = (role.addServices ?? [])
      .filter((s) => !has.has(s))
      .map((s) => serviceRef(s, role.name));
    const data: Record<string, unknown> = {};
    if (!found) data.name = role.name;
    if (role.description !== undefined && role.description !== (found?.description ?? "")) {
      data.description = role.description;
    }
    if (role.vlan !== undefined && (!found || accessVid(role.vlan) !== savedVid(found.vlan))) {
      data.vlan = String(accessVid(role.vlan));
    }
    if (role.cos !== undefined && role.cos !== found?.cos?.name) data.cos = role.cos;
    if (addServices.length > 0) data.addServices = addServices;
    if (Object.keys(data).length === 0) continue;
    if (found) {
      warnings.push(
        `Role "${role.name}" exists: it applies to everyone who gets this role from NAC.`,
      );
    }
    step(
      "mutateRole",
      `${found ? "Modify" : "Create"} role "${role.name}"` +
        `${found ? ` (${Object.keys(data).join(", ")})` : ""}.`,
      {
        mutationType: found ? "MODIFY" : "CREATE",
        ...(found ? { dataIdentifier: role.name } : {}),
        mutationData: data,
      },
      { name: role.name },
    );
  }

  return { steps, warnings, current, newRules };
}

// Applying.

const operation = (field: string, inputType: string, selection = "") =>
  `mutation ${field}($input: ${inputType}) { policy { ${field}(input: $input) { status message ${selection}} } }`;

const CREATE_DOMAIN = operation("mutateDomainCreateDelete", "DomainCreateDeleteInput!");
const LOCK_DOMAIN = operation("lockDomain", "LockDomainInput");
const UNLOCK_DOMAIN = operation("unlockDomain", "LockDomainInput");
const SAVE_DOMAIN = operation("saveDomain", "SaveDomainInput!");
const OPEN_DOMAIN =
  "query OpenPolicyDomain($input: DomainOpenInput!) { policy { openDomain(input: $input) { " +
  "status message result { domainLocked domainLockedByMe domainLockedBy } } } }";
const CLOSE_DOMAIN =
  "query ClosePolicyDomain($input: DomainCloseInput!) { policy { closeDomain(input: $input) { status message } } }";

function stepDocument(area: Area): string {
  const data = area === "mutateVlan" ? "data { vid name } " : "data { name } ";
  return operation(area, `${INPUT_TYPE[area]}!`, `result { isSuccess msg } ${data}`);
}

async function send<T>(
  client: NbiClient,
  document: string,
  field: string,
  input: unknown,
): Promise<Answer<T>> {
  const data = await client.query<{ policy: Record<string, Answer<T> | null> }>(document, {
    input,
  });
  return data.policy[field] ?? { status: "no result" };
}

/** Why the answer is not a success, or null. */
function failure(answer: Answer<unknown>): string | null {
  if (answer.status !== "SUCCESS") return `${answer.status}: ${answer.message ?? ""}`;
  if (answer.result?.isSuccess === false) return answer.result.msg ?? "not successful";
  return null;
}

async function must<T>(
  client: NbiClient,
  document: string,
  field: string,
  input: unknown,
): Promise<Answer<T>> {
  const answer = await send<T>(client, document, field, input);
  const why = failure(answer);
  if (why !== null) throw new Error(`${field} failed (${why})`);
  return answer;
}

/**
 * Open, lock, change, save, unlock, close. `planned` are the steps the user agreed to:
 * if the domain changed meanwhile, the steps differ and nothing is changed.
 */
async function apply(client: NbiClient, change: PolicyChange, planned: Step[]) {
  const { domain } = change;
  const results: { step: string; status: string; message: string | null }[] = [];
  const done = (step: string) => results.push({ step, status: "SUCCESS", message: null });
  let created = false;
  let opened = false;
  let locked = false;
  let saving = false;
  let saved = false;
  let failed: string | null = null;
  const leftovers: string[] = [];

  try {
    if (change.createDomain) {
      if (await domainExists(client, domain)) {
        throw new Error(`A policy domain "${domain}" exists now`);
      }
      await must(client, CREATE_DOMAIN, "mutateDomainCreateDelete", {
        domainName: domain,
        mutationType: "CREATE",
      });
      created = true;
      done(`Create policy domain "${domain}".`);
    }
    if (planned.length > 0) {
      const open = await send(client, OPEN_DOMAIN, "openDomain", {
        name: domain,
        returnCachedData: false,
      });
      const why = failure(open);
      if (why !== null) throw new Error(`openDomain failed (${why})`);
      opened = true;
      const holder = lockHolder(open.result);
      if (holder !== null) throw new Error(`The domain is locked by ${holder}`);
      // A lock of our own can be left over (26.11 keeps one after an unsaved change), and
      // `lockDomain` then answers "Conflict". No `revoke`: others' locks are never taken over.
      if (!open.result?.domainLockedByMe) await must(client, LOCK_DOMAIN, "lockDomain", {});
      locked = true;

      const { steps, newRules } = buildSteps(change, await readState(client, domain, false));
      // For a new domain the plan assumed an empty one; XIQ-SE may have put something in it.
      if (!isDeepStrictEqual(steps, planned)) {
        throw new Error("The domain is not as the plan expected. Plan the change again");
      }
      for (const step of steps) {
        const answer = await must<{ name?: string; vid?: number }>(
          client,
          stepDocument(step.operation),
          step.operation,
          step.input,
        );
        const got = answer.data;
        for (const key of ["name", "vid"] as const) {
          const wanted = step.expect[key];
          if (wanted !== undefined && got?.[key] !== wanted) {
            // E.g. XIQ-SE renames a duplicate to "name (1)".
            throw new Error(`${step.text} XIQ-SE answered with ${key} ${String(got?.[key])}`);
          }
        }
        done(step.text);
      }
      if (newRules.length > 0) {
        // `addRules` returns nothing to check, so read the open domain again.
        const { services } = await readState(client, domain, false);
        for (const { service, rule } of newRules) {
          const rules = services.find((s) => s.name === service)?.rules ?? [];
          if (!rules.some((r) => r.name === rule)) {
            throw new Error(`Rule "${rule}" is missing from service "${service}" after adding it`);
          }
        }
      }
      saving = true;
      // Never `overwriteNewer`: a newer version in the database makes the save fail.
      await must(client, SAVE_DOMAIN, "saveDomain", { name: domain, closeDomain: false });
      saved = true;
      done("Save the domain.");
    }
  } catch (err) {
    failed = (err as Error).message;
  }

  // Clean up in every case; a failure here does not undo a save.
  const cleanUp = async (what: string, action: () => Promise<Answer<unknown>>) => {
    try {
      const why = failure(await action());
      if (why !== null) leftovers.push(`${what} failed (${why})`);
    } catch (err) {
      leftovers.push(`${what} failed (${(err as Error).message})`);
    }
  };
  if (locked) {
    await cleanUp("unlockDomain", () => send(client, UNLOCK_DOMAIN, "unlockDomain", {}));
  }
  if (opened) {
    await cleanUp("closeDomain", () =>
      send(client, CLOSE_DOMAIN, "closeDomain", { name: domain, discardChanges: !saved }),
    );
  }

  const left = leftovers.length > 0 ? ` Left behind: ${leftovers.join("; ")}.` : "";
  if (failed === null) {
    return { status: "SUCCESS", message: `Saved to the database.${left}`, results };
  }
  const outcome =
    saving && !saved
      ? "The outcome of the save is unknown or failed: check the domain before planning again."
      : "Nothing was saved in the domain.";
  const empty = created
    ? ` The new domain "${domain}" exists (empty): plan again without createDomain.`
    : "";
  return {
    status: created || saving ? "MIXED_RESULTS" : "ERROR",
    message: `${failed}. ${outcome}${empty}${left}`,
    results: results.map((r) =>
      r.step.startsWith("Create policy domain")
        ? r
        : saving
          ? { ...r, status: "UNKNOWN", message: "the save was not confirmed" }
          : { ...r, status: "DISCARDED", message: "not saved" },
    ),
  };
}

const FABRIC_WARNING =
  "Saving a policy domain changes the behaviour of Fabric switches at once: they turn the domain's " +
  "configuration into dynamic ACLs when NAC authenticates a user. EXOS switches change only after " +
  "Enforce in the XIQ-SE GUI.";
const DEPLOY_NOTE = "Nothing is enforced: deploy the domain in the XIQ-SE GUI.";

/** Read the current state and list the steps. Changes nothing. */
export async function preparePolicyChange(
  client: NbiClient,
  change: PolicyChange,
): Promise<PreparedChange> {
  const { domain, createDomain = false } = change;
  const exists = await domainExists(client, domain);
  if (createDomain && exists) {
    throw new ChangeRefused(`A policy domain "${domain}" already exists.`);
  }
  if (!createDomain && !exists) {
    throw new ChangeRefused(
      `There is no policy domain "${domain}". Set createDomain to create it.`,
    );
  }
  const state = createDomain ? EMPTY : await readState(client, domain, true);
  if (state.lockedBy !== null) {
    throw new ChangeRefused(`Policy domain "${domain}" is locked by ${state.lockedBy}.`);
  }
  const { steps, warnings, current } = buildSteps(change, state);
  if (steps.length === 0 && !createDomain) {
    throw new ChangeRefused("Everything already matches; there is nothing to change.");
  }
  const descriptions = [
    ...(createDomain ? [`Create policy domain "${domain}" (written at once).`] : []),
    ...steps.map((s) => s.text),
    ...(steps.length > 0 ? ["Save the domain."] : []),
  ];
  const list = descriptions.map((d, i) => `${i + 1}. ${d}`).join("\n");
  return {
    summary: `Change policy domain "${domain}" in ${descriptions.length} step(s).`,
    warnings: [...warnings, FABRIC_WARNING, DEPLOY_NOTE],
    current: { steps: descriptions, ...current },
    mutation: `Steps, run in this order; a failure discards everything not yet saved:\n${list}`,
    variables: { change },
    resultPath: ["policy", "saveDomain"],
    followUp: `${DEPLOY_NOTE} ${FABRIC_WARNING}`,
    run: (client) => apply(client, change, steps),
  };
}
