import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { Instances } from "../src/instances.js";
import { createServer } from "../src/server.js";
import { MemoryAuditLog, silentLogger } from "./helpers.js";
import { manyDevices, PLANTED_SECRETS } from "./mock/fixtures.js";
import {
  MOCK_CLIENT_ID,
  MOCK_CLIENT_SECRET,
  MOCK_VERSION,
  startMockXiqse,
  type MockXiqse,
} from "./mock/xiqse.js";

/** Full stack against fake XIQ-SEs over real HTTPS: no MockAgent, no network access needed. */
let mock: MockXiqse;
let big: MockXiqse;
let client: Client;
const audit = new MemoryAuditLog();

/** One profile pointing at a fake instance. */
function source(label: string, port: number, clientSecret = MOCK_CLIENT_SECRET) {
  return {
    host: "127.0.0.1",
    port,
    auth: "oauth" as const,
    enableWrites: false,
    loadConfig: async () =>
      loadConfig({
        XIQSE_HOST: "127.0.0.1",
        XIQSE_PORT: String(port),
        XIQSE_LABEL: label,
        XIQSE_CLIENT_ID: MOCK_CLIENT_ID,
        XIQSE_CLIENT_SECRET: clientSecret,
      }),
  };
}

beforeAll(async () => {
  [mock, big] = await Promise.all([
    startMockXiqse(),
    // A long sysLocation makes every audit finding big, so a page of 200 does not fit.
    startMockXiqse({
      devices: manyDevices(600).map((d) => ({ ...d, sysLocation: "rack ".repeat(40) })),
    }),
  ]);
  const sources = new Map([
    ["mock", source("mock", mock.port)],
    ["big", source("big", big.port)],
    ["wrong-secret", source("wrong-secret", mock.port, "not-the-secret")],
  ]);
  const server = createServer(new Instances(sources, { logger: silentLogger, audit }));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  // After listTools the SDK client checks every result against its outputSchema.
  await client.listTools();
});

afterAll(async () => {
  await Promise.all([mock.close(), big.close()]);
});

async function call(name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: { profile: "mock", ...args } });
  const text = (result.content as { type: string; text: string }[]).map((c) => c.text).join("\n");
  return {
    isError: result.isError === true,
    text,
    // Everything the model would see, to check that secrets are in neither part.
    all: text + JSON.stringify(result.structuredContent ?? {}),
  };
}

const runQuery = (query: string, variables?: Record<string, unknown>, profile = "mock") =>
  call("run_query", { profile, query, ...(variables ? { variables } : {}) });

describe("end to end against the fake XIQ-SE", () => {
  it("check_connection logs in and reports the version and roles", async () => {
    const { isError, text } = await call("check_connection", {});
    expect(isError).toBe(false);
    expect(text).toContain(MOCK_VERSION);
    expect(text).toContain("NetSightUser");
  });

  it("search_api indexes the downloaded schema, including its # comments", async () => {
    const { text } = await call("search_api", { query: "list all managed devices" });
    expect(text).toContain("network.devices");
    expect(text).toContain("No filters and no paging");
  });

  it("describe_type works on a schema with undeclared scalars", async () => {
    const { isError, text } = await call("describe_type", { name: "Device" });
    expect(isError).toBe(false);
    expect(text).toContain("sysUpTime: Long");
  });

  it("run_query passes values as variables", async () => {
    const { isError, text } = await runQuery(
      "query ($ip: String) { network { device(ip: $ip) { sysName deviceData { vendor } } } }",
      { ip: "192.0.2.6" },
    );
    expect(isError).toBe(false);
    expect(text).toContain("firewall-1");
    expect(text).toContain("enterprises_12356");
    expect(mock.requests.at(-1)?.variables).toEqual({ ip: "192.0.2.6" });
  });

  it("run_query removes unset variables, which XIQ-SE cannot handle", async () => {
    const { isError, text } = await runQuery(
      "query ($first: Int, $max: Int) { accessControl { endSystems(firstResult: $first, maxResults: $max) { count endSystems { hostName } } } }",
      { max: 2 },
    );
    expect(isError).toBe(false);
    expect(text).toContain("laptop-2");
    expect(text).not.toContain("laptop-3");
    expect(mock.requests.at(-1)?.query).not.toContain("$first");
  });

  it("run_query explains the internal error for an argument that is required in fact", async () => {
    const { isError, text } = await runQuery(
      "{ accessControl { endSystemByMac { endSystem { hostName } } } }",
    );
    expect(isError).toBe(true);
    expect(text).toContain("macAddress");
  });

  it("run_query reads a workflow result without its secrets", async () => {
    const { isError, all } = await runQuery(
      "query ($id: Long!) { workflows { execution(executionId: $id) { status variables activityResults { name status message output } } } }",
      { id: 1 },
    );
    expect(isError).toBe(false);
    expect(all).toContain("ExtremeXOS version 33.6.1.14");
    expect(all).toContain("email server has not been configured.");
    expect(all).toContain("[redacted]");
    for (const secret of PLANTED_SECRETS) expect(all).not.toContain(secret);
  });

  it("run_query refuses mutations and secret fields without contacting the server", async () => {
    const before = mock.requests.length;
    const mutation = await runQuery('mutation { network { deleteDevices(ips: ["192.0.2.1"]) } }');
    const secret = await runQuery("{ administration { defaultV3Credential { authPassword } } }");
    expect(mutation.isError).toBe(true);
    expect(secret.isError).toBe(true);
    expect(mock.requests.length).toBe(before);
  });

  it("run_query cuts a large result, says so, and keeps profiles apart", async () => {
    const { isError, text } = await runQuery(
      "{ network { devices { ip sysName firmware sitePath deviceDisplayFamily } } }",
      undefined,
      "big",
    );
    expect(isError).toBe(false);
    expect(text).toMatch(/^\[big\]/);
    expect(text).toContain("of 600 items");
    expect(text.length).toBeLessThan(41_000);
    expect(text).not.toContain("firewall-1");
  });

  it("gets a new token and retries when XIQ-SE rejects the old one", async () => {
    await runQuery("{ network { devices { sysName } } }");
    const tokens = mock.tokensIssued();
    mock.revokeTokens();
    const { isError, text } = await runQuery("{ network { devices { sysName } } }");
    expect(isError).toBe(false);
    expect(text).toContain("exos-1");
    expect(mock.tokensIssued()).toBe(tokens + 1);
  });

  it("reports wrong credentials without echoing them", async () => {
    const { isError, text } = await call("check_connection", { profile: "wrong-secret" });
    expect(isError).toBe(true);
    expect(text).toContain("401");
    expect(text).not.toContain("not-the-secret");
  });

  it("audit log has entries and no token or secret", () => {
    const log = JSON.stringify(audit.entries);
    expect(audit.entries.length).toBeGreaterThan(0);
    expect(log).not.toContain("Bearer");
    expect(log).not.toContain("eyJ");
    for (const secret of [...PLANTED_SECRETS, MOCK_CLIENT_SECRET, "not-the-secret"]) {
      expect(log).not.toContain(secret);
    }
  });

  it("audit_devices filters, summarises and pages", async () => {
    const { isError, text, all } = await call("audit_devices", {
      filter: { site: "Fabric" },
      limit: 1,
    });
    expect(isError).toBe(false);
    expect(text).toContain('"checked":2');
    expect(text).toContain('"nextOffset":1');
    expect(all).toContain("NAC switch vs site");
    for (const secret of PLANTED_SECRETS) expect(all).not.toContain(secret);
  });

  it("audit_devices skips no device when a page is cut to fit", async () => {
    const seen: string[] = [];
    let offset: number | undefined = 0;
    let cut = false;
    while (offset !== undefined) {
      const result = await client.callTool({
        name: "audit_devices",
        arguments: { profile: "big", includeClean: true, limit: 200, offset },
      });
      const page = result.structuredContent as { devices: { ip: string }[]; nextOffset?: number };
      seen.push(...page.devices.map((d) => d.ip));
      cut ||= page.devices.length < 200;
      offset = page.nextOffset;
    }
    expect(cut).toBe(true);
    expect(seen).toHaveLength(600);
    expect(new Set(seen).size).toBe(new Set(manyDevices(600).map((d) => d.ip)).size);
  });

  it("search_api finds the NAC enforce preview from 'waiting to be enforced'", async () => {
    const { text } = await call("search_api", {
      query: "what changes are waiting to be enforced on NAC engines",
    });
    expect(text).toContain("accessControl.enforcePreviewForAllEngines");
  });
});
