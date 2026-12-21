import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PLAN_TTL_MS, PlanStore } from "../src/changes/plans.js";
import type { PreparedChange } from "../src/changes/actions.js";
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
const audit = new MemoryAuditLog();

function source(label: string, enableWrites: boolean): InstanceSource {
  return {
    host: "127.0.0.1",
    port: mock.port,
    auth: "oauth",
    enableWrites,
    loadConfig: async () =>
      loadConfig({
        XIQSE_HOST: "127.0.0.1",
        XIQSE_PORT: String(mock.port),
        XIQSE_LABEL: label,
        XIQSE_CLIENT_ID: MOCK_CLIENT_ID,
        XIQSE_CLIENT_SECRET: MOCK_CLIENT_SECRET,
        XIQSE_ENABLE_WRITES: String(enableWrites),
      }),
  };
}

async function connect(sources: Map<string, InstanceSource>): Promise<Client> {
  const server = createServer(new Instances(sources, { logger: silentLogger, audit }));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const connected = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(serverSide), connected.connect(clientSide)]);
  return connected;
}

beforeAll(async () => {
  mock = await startMockXiqse();
  client = await connect(
    new Map([
      ["rw", { ...source("rw", true), stillWritable: () => stillWritable }],
      ["rw2", source("rw2", true)],
      ["ro", source("ro", false)],
    ]),
  );
});

beforeEach(() => {
  stillWritable = true;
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

describe("PlanStore", () => {
  it("expires plans", () => {
    let now = 0;
    const store = new PlanStore(() => now);
    const { token } = store.add("rw", {} as PreparedChange);
    now = PLAN_TTL_MS;
    expect(store.take("rw", token)).toBeUndefined();
  });
});
