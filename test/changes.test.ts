import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PLAN_TTL_MS, PlanStore } from "../src/changes/plans.js";
import type { PreparedChange } from "../src/changes/plans.js";
import { loadConfig } from "../src/config.js";
import { Instances, type InstanceSource } from "../src/instances.js";
import { createServer } from "../src/server.js";
import { MemoryAuditLog, silentLogger } from "./helpers.js";
import { MOCK_CLIENT_ID, MOCK_CLIENT_SECRET, startMockXiqse } from "./mock/xiqse.js";
import type { MockXiqse } from "./mock/xiqse.js";

/** plan_change / apply_change against the fake XIQ-SE. */
let mock: MockXiqse;
let client: Client;
let stillWritable = true;
let stillCustom = true;
const audit = new MemoryAuditLog();

function source(label: string, enableWrites: boolean, customMutations = false): InstanceSource {
  return {
    host: "127.0.0.1",
    port: mock.port,
    auth: "oauth",
    enableWrites,
    customMutations,
    loadConfig: async () =>
      loadConfig({
        XIQSE_HOST: "127.0.0.1",
        XIQSE_PORT: String(mock.port),
        XIQSE_LABEL: label,
        XIQSE_CLIENT_ID: MOCK_CLIENT_ID,
        XIQSE_CLIENT_SECRET: MOCK_CLIENT_SECRET,
        XIQSE_ENABLE_WRITES: String(enableWrites),
        XIQSE_CUSTOM_MUTATIONS: String(customMutations),
      }),
  };
}

async function connect(sources: Map<string, InstanceSource>): Promise<Client> {
  const server = createServer(new Instances(sources, { logger: silentLogger, audit }));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const connected = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(serverSide), connected.connect(clientSide)]);
  // After listTools the SDK client checks every result against its outputSchema.
  await connected.listTools();
  return connected;
}

beforeAll(async () => {
  mock = await startMockXiqse();
  client = await connect(
    new Map([
      ["rw", { ...source("rw", true), stillWritable: () => stillWritable }],
      ["rw2", source("rw2", true)],
      ["cm", { ...source("cm", true, true), stillCustomMutations: () => stillCustom }],
      ["ro", source("ro", false)],
    ]),
  );
});

beforeEach(() => {
  stillWritable = true;
  stillCustom = true;
});

afterAll(async () => {
  await mock.close();
});

async function call(name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: { profile: "rw", ...args } });
  const content = result.content as { type: string; text: string }[];
  return {
    isError: result.isError === true,
    text: content.map((c) => c.text).join("\n"),
    data: (result.structuredContent ?? {}) as Record<string, unknown>,
  };
}

const mutations = () => mock.requests.filter((r) => r.query.startsWith("mutation"));

async function plan(change: Record<string, unknown>, profile = "rw") {
  const planned = await call("plan_change", { profile, change });
  expect(planned.isError, planned.text).toBe(false);
  return planned;
}

const addGuest = { action: "add_mac_to_group", group: "Guests", mac: "00-00-5e-00-53-01" };

describe("plan_change and apply_change", () => {
  it("exist only when some profile enables writes", async () => {
    const names = async (c: Client) => (await c.listTools()).tools.map((t) => t.name);
    expect(await names(client)).toContain("apply_change");
    const readOnly = await connect(new Map([["ro", source("ro", false)]]));
    expect(await names(readOnly)).not.toContain("plan_change");
    expect(await names(readOnly)).not.toContain("apply_change");
    const apply = (await client.listTools()).tools.find((t) => t.name === "apply_change");
    expect(apply?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });

  it("plans without changing anything, then applies exactly once", async () => {
    const before = mutations().length;
    const planned = await plan(addGuest);
    expect(planned.text).toContain("00:00:5E:00:53:01");
    expect(mutations().length).toBe(before);

    const applied = await call("apply_change", { token: planned.data.token });
    expect(applied.isError, applied.text).toBe(false);
    expect(applied.data.status).toBe("SUCCESS");
    expect(mutations().at(-1)?.variables).toEqual({
      input: { group: "Guests", value: "00:00:5E:00:53:01" },
    });

    const again = await call("apply_change", { token: planned.data.token });
    expect(again.isError).toBe(true);
    expect(mutations().length).toBe(before + 1);
    expect(audit.entries.some((e) => e.kind === "mutation" && e.instance === "rw")).toBe(true);
  });

  it("removes a MAC that the previous state shows as a member", async () => {
    const planned = await plan({
      action: "remove_mac_from_group",
      group: "Printers",
      mac: "00:00:5E:00:53:00",
    });
    expect(planned.data.warnings).toEqual([]);
    const applied = await call("apply_change", { token: planned.data.token });
    expect(applied.data.status).toBe("SUCCESS");
  });

  it("reports which groups the MAC is in", async () => {
    const change = { action: "add_mac_to_group", mac: "00:00:5E:00:53:0A" };
    const first = await plan({ ...change, group: "Printers" });
    expect(first.data.warnings).toEqual([]);
    await call("apply_change", { token: first.data.token });

    const same = await plan({ ...change, group: "Printers" });
    expect(same.data.current).toMatchObject({ isMember: true, otherGroups: [] });
    expect(same.text).toContain("already in");

    const stays = await plan({ ...change, group: "Guests" });
    expect(stays.data.current).toMatchObject({ isMember: false, otherGroups: ["Printers"] });
    expect(stays.text).toContain("will stay there: Printers");

    const moves = await plan({ ...change, group: "Guests", removeFromOtherGroups: true });
    expect(moves.text).toContain("removed from other groups: Printers");
  });

  it("warns when the MAC to remove is not in the group", async () => {
    const planned = await plan({
      action: "remove_mac_from_group",
      group: "Guests",
      mac: "00:00:5E:00:53:EE",
    });
    expect(planned.text).toContain("is not in");
  });

  it("reauthenticates and rediscovers", async () => {
    for (const change of [
      { action: "reauthenticate", mac: "00:00:5E:00:53:02" },
      { action: "rediscover_devices", ips: ["192.0.2.1"] },
    ]) {
      const planned = await plan(change);
      const applied = await call("apply_change", { token: planned.data.token });
      expect(applied.data.status, applied.text).toBe("SUCCESS");
    }
  });

  it("sends the device id with an archive request", async () => {
    const planned = await plan({ action: "create_archive", ips: ["192.0.2.2"], name: "Backup" });
    const applied = await call("apply_change", { token: planned.data.token });
    expect(applied.data.status, applied.text).toBe("SUCCESS");
    expect(mutations().at(-1)?.variables).toEqual({
      input: { archives: [{ id: 2, ipAddress: "192.0.2.2", archiveName: "Backup" }] },
    });
  });

  describe("Service Definition rows", () => {
    const row = (over: Record<string, unknown> = {}) => ({
      definition: "Lab",
      application: "Data",
      vid: 100,
      vlanName: "Users",
      isid: 200100,
      serviceName: "Users-I-SID",
      ...over,
    });
    const rows = (...list: Record<string, unknown>[]) => ({
      action: "add_service_definition_rows",
      rows: list,
    });

    it("creates what is missing in order, then skips it when planned again", async () => {
      const planned = await plan(
        rows(row(), row({ vid: 101, vlanName: "Voice", isid: 200101, serviceName: "Voice-I-SID" })),
      );
      const current = planned.data.current as { steps: string[] };
      expect(current.steps.map((s) => s.split(" ")[0])).toEqual([
        "Create",
        "Add",
        "Add",
        "Add",
        "Add",
        "Add",
      ]);
      expect(planned.text).toContain("database only");
      const sent = mutations().length;
      const applied = await call("apply_change", { token: planned.data.token });
      expect(applied.data.status, applied.text).toBe("SUCCESS");
      expect(mutations().length).toBe(sent + 6);
      expect(applied.text).toContain("Configure Device");

      const again = await call("plan_change", { change: rows(row()) });
      expect(again.isError).toBe(true);
      expect(again.text).toContain("nothing to change");
    });

    it("renames what differs and leaves the rest alone", async () => {
      const planned = await plan(rows(row({ vlanName: "Staff", serviceName: "Staff-I-SID" })));
      expect(planned.text).toContain("will be renamed");
      expect(planned.text).toContain("will change");
      const applied = await call("apply_change", { token: planned.data.token });
      expect(applied.data.status, applied.text).toBe("SUCCESS");
      const last = mutations().at(-1)?.variables as {
        input: { serviceApplicationConfig: unknown };
      };
      expect(JSON.stringify(last)).toContain("Staff-I-SID");
      expect(JSON.stringify(last)).toContain('"id":');
      // A rename must not send vrfId: -1 would unbind the VLAN from its VRF.
      const renamed = JSON.stringify(mutations().map((m) => m.variables));
      expect(renamed).toContain('"mutationType":"UPDATE","vlans":[{"vid":100,"name":"Staff"}]');
    });

    it("adds rows to an existing definition", async () => {
      // Campus exists, its Guest application has no VLAN 300 yet.
      const planned = await plan(
        rows(
          row({ definition: "Campus", application: "Guest", vid: 300, vlanName: "Cam", isid: 1 }),
        ),
      );
      const ok = await call("apply_change", { token: planned.data.token });
      expect(ok.data.status).toBe("SUCCESS");
    });

    it.each([
      [rows(row(), row({ vlanName: "Other", isid: 5 })), "two different names"],
      [rows(row(), row({ serviceName: "Other" })), "two different services"],
    ])("refuses rows that disagree: %o", async (change, message) => {
      const planned = await call("plan_change", { change });
      expect(planned.isError).toBe(true);
      expect(planned.text).toContain(message);
    });

    it("refuses a row outside the ranges", async () => {
      const planned = await call("plan_change", { change: rows(row({ vid: 5000 })) });
      expect(planned.isError).toBe(true);
    });
  });

  describe("removing an L2 service", () => {
    const remove = {
      action: "remove_l2_service_from_service_definition",
      definition: "Campus",
    };

    it("refuses a VLAN that another service uses, and VLAN 1", async () => {
      const add = await plan({
        action: "add_service_definition_rows",
        rows: [
          {
            definition: "Campus",
            application: "Guest",
            vid: 600,
            vlanName: "S",
            isid: 6001,
            serviceName: "S1",
          },
          {
            definition: "Campus",
            application: "Guest",
            vid: 600,
            vlanName: "S",
            isid: 6002,
            serviceName: "S2",
          },
        ],
      });
      expect((await call("apply_change", { token: add.data.token })).data.status).toBe("SUCCESS");
      const shared = await call("plan_change", {
        change: { ...remove, isid: 6001, removeVlan: true },
      });
      expect(shared.isError).toBe(true);
      expect(shared.text).toContain("also used by");
    });

    it("removes only the service when the VLAN is not asked for", async () => {
      const planned = await plan({ ...remove, isid: 6002 });
      const sent = mutations().length;
      const applied = await call("apply_change", { token: planned.data.token });
      expect(applied.data.status, applied.text).toBe("SUCCESS");
      expect(mutations().length).toBe(sent + 1);
      expect(applied.text).toContain("Configure Device");
    });

    it("removes the last service, then the VLAN it freed", async () => {
      const planned = await plan({ ...remove, isid: 6001, removeVlan: true });
      const sent = mutations().length;
      const applied = await call("apply_change", { token: planned.data.token });
      expect(applied.data.status, applied.text).toBe("SUCCESS");
      const bodies = mutations()
        .slice(sent)
        .map((m) => JSON.stringify(m.variables));
      expect(bodies).toHaveLength(2);
      expect(bodies[0]).toContain("l2ServiceConfig");
      expect(bodies[1]).toContain("vlanConfig");
      const gone = await call("plan_change", { change: { ...remove, isid: 6001 } });
      expect(gone.isError).toBe(true);
      expect(gone.text).toContain("No L2 service");
    });

    it("lets a VLAN be removed once no service uses it", async () => {
      const planned = await call("plan_change", {
        change: {
          action: "remove_vlan_from_service_definition",
          definition: "Campus",
          application: "Data",
          vid: 20,
        },
      });
      expect(planned.isError).toBe(true);
      expect(planned.text).toContain("remove_l2_service_from_service_definition");
    });
  });

  describe("Service Definitions", () => {
    const remove = {
      action: "remove_vlan_from_service_definition",
      definition: "Campus",
      application: "Guest",
      vid: 10,
    };

    it("asks for the application when the VLAN is in several", async () => {
      const planned = await call("plan_change", {
        change: { ...remove, application: undefined },
      });
      expect(planned.isError).toBe(true);
      expect(planned.text).toContain("several service applications");
    });

    it("removes a VLAN and sends the ids read from the instance", async () => {
      const planned = await plan(remove);
      expect(planned.data.current).toMatchObject({ application: "Guest" });
      expect(planned.text).toContain("database only");
      const applied = await call("apply_change", { token: planned.data.token });
      expect(applied.data.status, applied.text).toBe("SUCCESS");
      expect(applied.text).toContain("Still to do");
      expect(applied.text).toContain("Configure Device");
      expect(mutations().at(-1)?.variables).toEqual({
        input: {
          definitionId: 7,
          serviceApplicationConfig: {
            mutationType: "UPDATE",
            applications: [
              { id: 72, vlanConfig: { mutationType: "REMOVE", vlans: [{ vid: 10 }] } },
            ],
          },
        },
      });
      // The VLAN is gone, so planning it again is refused.
      const again = await call("plan_change", { change: remove });
      expect(again.isError).toBe(true);
      expect(again.text).toContain("has no VLAN 10");
    });

    it("refuses to remove a VLAN that an L2 service uses", async () => {
      const planned = await call("plan_change", {
        change: { ...remove, application: undefined, vid: 20 },
      });
      expect(planned.isError).toBe(true);
      expect(planned.text).toContain("Voice-I-SID");
    });

    it("adds a VLAN and refuses one that exists", async () => {
      const add = {
        action: "add_vlan_to_service_definition",
        definition: "Campus",
        application: "Guest",
        vid: 30,
        name: "IoT",
      };
      const applied = await call("apply_change", { token: (await plan(add)).data.token });
      expect(applied.data.status, applied.text).toBe("SUCCESS");
      const again = await call("plan_change", { change: add });
      expect(again.isError).toBe(true);
      expect(again.text).toContain("already in");
    });

    it.each([
      [{ ...remove, definition: "Nope" }, "no Service Definition"],
      [{ ...remove, application: "Nope" }, "no service application"],
    ])("refuses what does not match the instance: %o", async (change, message) => {
      const planned = await call("plan_change", { change });
      expect(planned.isError).toBe(true);
      expect(planned.text).toContain(message);
    });
  });

  it("reports partial failure as an error", async () => {
    // 192.0.2.5 is the AP that is down.
    const planned = await plan({
      action: "create_archive",
      ips: ["192.0.2.1", "192.0.2.5"],
      name: "before-upgrade",
    });
    expect(planned.text).toContain("192.0.2.5 is down");
    const applied = await call("apply_change", { token: planned.data.token });
    expect(applied.isError).toBe(true);
    expect(applied.text).toContain("PARTIAL FAILURE");
    expect(applied.text).toContain("unreachable");
  });

  it.each([
    [{ ...addGuest, group: "Nope" }, "no end-system group"],
    [{ ...addGuest, group: "Admins" }, "not MAC"],
    [{ action: "reauthenticate", mac: "00:00:5E:00:53:FF" }, "no end system"],
    [{ action: "rediscover_devices", ips: ["192.0.2.200"] }, "No managed device"],
  ])("refuses a plan that does not match the instance: %o", async (change, message) => {
    const planned = await call("plan_change", { change });
    expect(planned.isError).toBe(true);
    expect(planned.text).toContain(message);
  });

  it("refuses anything outside the list of actions", async () => {
    const before = mock.requests.length;
    const planned = await call("plan_change", {
      change: { action: "delete_devices", ips: ["192.0.2.1"] },
    });
    expect(planned.isError).toBe(true);
    expect(mock.requests.length).toBe(before);
  });

  it("refuses a read-only profile without contacting it", async () => {
    const before = mock.requests.length;
    const planned = await call("plan_change", { profile: "ro", change: addGuest });
    expect(planned.isError).toBe(true);
    expect(planned.text).toContain("Writes are disabled");
    expect(mock.requests.length).toBe(before);
  });

  it("does not let a token cross profiles", async () => {
    const planned = await plan(addGuest);
    const before = mutations().length;
    for (const profile of ["rw2", "ro"]) {
      const applied = await call("apply_change", { profile, token: planned.data.token });
      expect(applied.isError).toBe(true);
    }
    expect(mutations().length).toBe(before);
  });

  it("refuses to apply after the profile was switched back to read-only", async () => {
    const planned = await plan(addGuest);
    stillWritable = false;
    const before = mutations().length;
    const applied = await call("apply_change", { token: planned.data.token });
    expect(applied.isError).toBe(true);
    expect(mutations().length).toBe(before);
  });
});

describe("policy domain changes", () => {
  const rows = {
    vlans: [{ vid: 40, name: "Cameras" }],
    services: [
      {
        name: "Video",
        rules: [
          {
            name: "RTSP",
            traffic: { type: "tcp_udp", protocol: "tcp", direction: "destination", port: "554" },
            vlan: "permit",
            cos: "Gold",
          },
        ],
      },
    ],
    roles: [{ name: "Camera", vlan: 40, addServices: ["Video"] }],
  };
  const edit = (domain: string, extra: object = {}) => ({
    action: "edit_policy_domain",
    domain,
    ...rows,
    ...extra,
  });
  const domain = (name: string) => mock.policy.domains.get(name);
  const sent = (field: string) => mock.requests.filter((r) => r.query.includes(`${field}(`));
  const apply = (token: unknown) => call("apply_change", { token });
  const untouched = () => {
    expect(mock.policy.open.size).toBe(0);
    expect(mock.policy.lock).toBeNull();
  };

  beforeEach(() => {
    mock.policy.lock = null;
    mock.policy.failOn = null;
  });

  it("creates a domain and fills it with one save", async () => {
    // A new domain has no known class of service at plan time.
    const services = [
      { ...rows.services[0], rules: [{ ...rows.services[0]?.rules[0], cos: undefined }] },
    ];
    const planned = await plan(edit("Branch", { createDomain: true, services }));
    expect(planned.text).toContain("Fabric switches");
    expect(domain("Branch")).toBeUndefined();

    const saves = sent("saveDomain").length;
    const applied = await apply(planned.data.token);
    expect(applied.isError, applied.text).toBe(false);
    expect(sent("saveDomain").length).toBe(saves + 1);
    expect(domain("Branch")?.vlans.at(-1)).toEqual({ vid: 40, name: "Cameras" });
    expect(domain("Branch")?.services[0]?.rules.map((r) => r.name)).toEqual(["RTSP"]);
    expect(domain("Branch")?.roles[0]).toMatchObject({
      name: "Camera",
      vlan: { vid: 40 },
      services: [{ name: "Video", global: false }],
    });
    untouched();
  });

  it("modifies an existing domain, shows the old state and only adds to lists", async () => {
    const planned = await plan({
      action: "edit_policy_domain",
      domain: "Campus",
      vlans: [{ vid: 30, name: "Office" }],
      services: [{ name: "Web", rules: [{ name: "HTTPS", vlan: "deny" }] }],
      roles: [{ name: "Employee", description: "Office devices", addServices: ["Web", "Shared"] }],
    });
    expect(planned.text).toContain("Staff devices");
    expect(planned.text).toContain("everyone who gets this role");
    const applied = await apply(planned.data.token);
    expect(applied.isError, applied.text).toBe(false);
    expect(domain("Campus")?.vlans[1]).toEqual({ vid: 30, name: "Office" });
    expect(domain("Campus")?.services[0]?.rules[0]?.vlan).toEqual({ vid: 0 });
    const rule = sent("mutateRule").at(-1)?.variables as { input: { mutationData: object } };
    expect(rule.input.mutationData).toEqual({ name: "HTTPS", vlan: "0" });
    const role = sent("mutateRole").at(-1)?.variables as { input: { mutationData: object } };
    expect(role.input.mutationData).toEqual({
      description: "Office devices",
      addServices: [{ name: "Shared", global: true }],
    });
    untouched();
  });

  it.each([
    [{ domain: "Campus", createDomain: true }, "already exists"],
    [{ domain: "campus", createDomain: true }, "already exists"],
    [{ domain: "Nowhere" }, "no policy domain"],
    [{ domain: "Campus", roles: [{ name: "X", vlan: 999 }] }, "VLAN 999 is not in the domain"],
    [{ domain: "Campus", roles: [{ name: "X", cos: "Nope" }] }, "no class of service"],
    [{ domain: "Campus", roles: [{ name: "X", addServices: ["Nope"] }] }, "no service"],
    [{ domain: "Campus", services: [{ name: "Shared" }] }, "global"],
    [{ domain: "Campus", services: [{ name: "Web", rules: [{ name: "New" }] }] }, "traffic"],
    [{ domain: "Campus", roles: [{ name: "Employee" }] }, "nothing to change"],
  ])("refuses %o", async (change, message) => {
    const before = mutations().length;
    const planned = await call("plan_change", {
      change: { action: "edit_policy_domain", ...change },
    });
    expect(planned.isError).toBe(true);
    expect(planned.text).toContain(message);
    expect(mutations().length).toBe(before);
    expect(mock.policy.open.size).toBe(0);
  });

  const newRole = { action: "edit_policy_domain", domain: "Campus", roles: [{ name: "Guest" }] };

  it("refuses a domain that somebody else has locked, at plan and at apply", async () => {
    mock.policy.lock = "other-admin";
    const refused = await call("plan_change", { change: newRole });
    expect(refused.text).toContain("locked by other-admin");

    mock.policy.lock = null;
    const planned = await plan(newRole);
    mock.policy.lock = "other-admin";
    const before = sent("saveDomain").length;
    const applied = await apply(planned.data.token);
    expect(applied.isError).toBe(true);
    expect(applied.text).toContain("locked by other-admin");
    expect(sent("saveDomain").length).toBe(before);
    expect(sent("unlockDomain").every((r) => !r.query.includes("revoke"))).toBe(true);
    expect(mock.policy.lock).toBe("other-admin");
    expect(mock.policy.open.size).toBe(0);
  });

  it.each(["mutateRole", "saveDomain"])("saves nothing when %s fails", async (operation) => {
    const planned = await plan({ ...newRole, vlans: [{ vid: 50, name: "Lab" }] });
    mock.policy.failOn = operation;
    const applied = await apply(planned.data.token);
    expect(applied.isError).toBe(true);
    expect(applied.text).toContain(`${operation} failed`);
    expect(domain("Campus")?.vlans.some((v) => v.vid === 50)).toBe(false);
    untouched();
  });

  it("changes nothing when the domain changed after the plan", async () => {
    const planned = await plan({ ...newRole, roles: [{ name: "Visitor" }] });
    domain("Campus")?.roles.push({
      name: "Visitor",
      description: "",
      vlan: null,
      cos: null,
      services: [],
    });
    const before = sent("mutateRole").length;
    const applied = await apply(planned.data.token);
    expect(applied.isError).toBe(true);
    expect(sent("mutateRole").length).toBe(before);
    untouched();
  });

  it("applies over a lock of its own that was left behind, and releases it", async () => {
    const planned = await plan({ ...newRole, roles: [{ name: "Printer" }] });
    mock.policy.lock = "me";
    const applied = await apply(planned.data.token);
    expect(applied.isError, applied.text).toBe(false);
    untouched();
  });

  it("sees that a role without a VLAN action already matches none", async () => {
    domain("Campus")?.roles.push({
      name: "Open",
      description: "",
      vlan: null,
      cos: null,
      services: [],
    });
    const planned = await call("plan_change", {
      change: {
        action: "edit_policy_domain",
        domain: "Campus",
        roles: [{ name: "Open", vlan: "none" }],
      },
    });
    expect(planned.text).toContain("nothing to change");
  });

  it("never sends a list that replaces, a revoke, overwriteNewer or an enforce", () => {
    const bodies = JSON.stringify(mock.requests.filter((r) => r.query.includes("policy")));
    // `"change"` rows are not sent; what reaches XIQ-SE is in `input`.
    const inputs = JSON.stringify(sent("mutateRole").concat(sent("mutateService")));
    expect(inputs).not.toMatch(/"(services|rules|serviceGroups)":/);
    expect(bodies).not.toMatch(/revoke|overwriteNewer|enforceDomain|verifyDomain|DELETE/);
  });
});

const addVlan = `mutation ($input: ServiceDefinitionMutationInput!) {
  network { updateServiceDefinition(input: $input) { status message } } }`;

function vlanInput(mutationType: string, vlan = { vid: 40, name: "Cameras" }) {
  return {
    input: {
      definitionId: 7,
      serviceApplicationConfig: {
        mutationType: "UPDATE",
        applications: [{ id: 72, vlanConfig: { mutationType, vlans: [vlan] } }],
      },
    },
  };
}

describe("plan_custom_mutation", () => {
  const custom = (args: Record<string, unknown>) =>
    call("plan_custom_mutation", { profile: "cm", ...args });

  it("exists only when some profile turns custom mutations on", async () => {
    const names = async (c: Client) => (await c.listTools()).tools.map((t) => t.name);
    expect(await names(client)).toContain("plan_custom_mutation");
    const plain = await connect(new Map([["rw", source("rw", true)]]));
    expect(await names(plain)).not.toContain("plan_custom_mutation");
  });

  it("refuses a profile that has writes but not custom mutations", async () => {
    const before = mock.requests.length;
    const planned = await custom({ profile: "rw", mutation: addVlan, variables: vlanInput("ADD") });
    expect(planned.isError).toBe(true);
    expect(planned.text).toContain("Custom mutations are off");
    expect(mock.requests.length).toBe(before);
  });

  it("plans, shows the state before and applies through apply_change", async () => {
    const sent = mutations().length;
    const planned = await custom({
      mutation: addVlan,
      variables: vlanInput("ADD"),
      before: "{ network { allServiceDefinitions { definitionName } } }",
    });
    expect(planned.isError, planned.text).toBe(false);
    expect(planned.text).toContain("written by the model");
    expect(planned.text).toContain("Campus");
    expect(mutations().length).toBe(sent);

    const applied = await call("apply_change", { profile: "cm", token: planned.data.token });
    expect(applied.data.status, applied.text).toBe("SUCCESS");
    expect(mutations().at(-1)?.variables).toEqual(vlanInput("ADD"));
  });

  it("warns when no state before was given", async () => {
    const planned = await custom({
      mutation: addVlan,
      variables: vlanInput("ADD", { vid: 41, name: "X" }),
    });
    expect(planned.text).toContain("No state before");
  });

  /** A tuple type: like `tuple[str, str, dict, str]` in Python. */
  type Refusal = [name: string, mutation: string, variables: object, message: string];

  it.each<Refusal>([
    ["a removal in the variables", addVlan, vlanInput("REMOVE"), "removes or replaces"],
    ["a whole-list replace", addVlan, vlanInput("REPLACE_ALL"), "removes or replaces"],
    ...["REMOVE", "REMOVE_ALL", "REPLACE", "REPLACE_ALL"].map((value): Refusal => {
      // A default in the declaration is sent to XIQ-SE although no variable carries it.
      const mutation = addVlan.replace(
        "ServiceDefinitionMutationInput!",
        `ServiceDefinitionMutationInput = {definitionId: 7, serviceApplicationConfig: ` +
          `{mutationType: UPDATE, applications: [{id: 72, vlanConfig: {mutationType: ${value}, ` +
          `vlans: [{vid: 10}]}}]}}`,
      );
      return [`${value} as a variable default`, mutation, {}, "default value"];
    }),
    ...["removeVlans", "deleteVlans"].map((key): Refusal => [
      `a ${key} list`,
      addVlan,
      { input: { ...vlanInput("ADD").input, [key]: [10] } },
      "removes or replaces",
    ]),
    ...Object.entries({
      removeFromOtherGroups: true,
      removeServices: [{ id: 1 }],
      removeRules: [{ id: 1 }],
    }).map(([key, value]): Refusal => [
      `${key} in the variables`,
      addVlan,
      { input: { ...vlanInput("ADD").input, [key]: value } },
      "removes or replaces",
    ]),
    ["the value RESET_ADD", addVlan, vlanInput("RESET_ADD"), "removes or replaces"],
    [
      "a delete operation",
      'mutation { network { deleteDevices(ips: ["192.0.2.1"]) } }',
      {},
      "not allowed",
    ],
    [
      "an enforce operation",
      'mutation { network { enforceDomain(name: "d") } }',
      {},
      "not allowed",
    ],
    [
      "a configure operation",
      'mutation { network { configureDevice(ips: ["192.0.2.1"]) } }',
      {},
      "not allowed",
    ],
    [
      "a literal value",
      'mutation { network { rediscoverDevices(input: { devices: [{ ipAddress: "192.0.2.1" }] }) { status } } }',
      {},
      "as a variable",
    ],
    [
      "a result without status",
      "mutation ($input: ServiceDefinitionMutationInput!) { network { updateServiceDefinition(input: $input) { message } } }",
      vlanInput("ADD"),
      "select `status`",
    ],
    ["two operations", `${addVlan} ${addVlan}`, vlanInput("ADD"), "exactly one"],
    ["a query", "{ network { devices { ip } } }", {}, "Only one mutation"],
    ["an unknown field", "mutation { network { nope { status } } }", {}, "Invalid mutation"],
  ])("refuses %s", async (_name, mutation, variables, message) => {
    const sent = mutations().length;
    const planned = await custom({ mutation, variables });
    expect(planned.isError).toBe(true);
    expect(planned.text).toContain(message);
    expect(mutations().length).toBe(sent);
  });

  it("refuses to apply after custom mutations were switched off", async () => {
    const planned = await custom({
      mutation: addVlan,
      variables: vlanInput("ADD", { vid: 42, name: "Y" }),
    });
    stillCustom = false;
    const sent = mutations().length;
    const applied = await call("apply_change", { profile: "cm", token: planned.data.token });
    expect(applied.isError).toBe(true);
    expect(mutations().length).toBe(sent);
  });

  it("does not run a state-changing query as `before`", async () => {
    const planned = await custom({
      mutation: addVlan,
      variables: vlanInput("ADD", { vid: 43, name: "Z" }),
      before: "mutation { network { rediscoverDevices(input: { devices: [] }) { status } } }",
    });
    expect(planned.isError).toBe(true);
  });
});

describe("PlanStore", () => {
  it("expires plans", () => {
    let now = 0;
    const store = new PlanStore(() => now);
    const { token } = store.add("rw", {} as PreparedChange);
    now = PLAN_TTL_MS;
    expect(store.take("rw", token)).toBeUndefined();
  });
});
