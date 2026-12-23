import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";
import { Instances, type InstanceSource } from "../src/instances.js";
import { createServer } from "../src/server.js";
import { headerOf, makeJwt, MemoryAuditLog, mockHttp, silentLogger } from "./helpers.js";

const TOKEN_PATH = "/oauth/token/access-token?grant_type=client_credentials";

function source(name: string): InstanceSource {
  return {
    host: `${name}.test`,
    port: 8443,
    auth: "oauth",
    enableWrites: false,
    loadConfig: async () =>
      loadConfig({
        XIQSE_HOST: `${name}.test`,
        XIQSE_LABEL: name,
        XIQSE_CLIENT_ID: `${name}-id`,
        XIQSE_CLIENT_SECRET: "secret",
      }),
  };
}

async function connect(overrides: Record<string, Partial<InstanceSource>> = {}) {
  const { agent, http } = mockHttp();
  const audit = new MemoryAuditLog();
  const sources = new Map(
    ["alpha", "beta"].map((name) => [name, { ...source(name), ...overrides[name] }]),
  );
  const server = createServer(new Instances(sources, { logger: silentLogger, http, audit }));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  // After listTools the SDK client checks every result against its outputSchema.
  await client.listTools();

  /** Answers for one instance; it accepts only its own client id and token. */
  const serve = (name: string) => {
    const pool = agent.get(`https://${name}.test:8443`);
    const token = makeJwt({ iat: 0, exp: 3600, roles: [`${name}-role`] });
    const basic = "Basic " + Buffer.from(`${name}-id:secret`).toString("base64");
    pool
      .intercept({ path: TOKEN_PATH, method: "POST" })
      .reply((req) =>
        headerOf(req, "authorization") === basic
          ? { statusCode: 200, data: { access_token: token } }
          : { statusCode: 401 },
      );
    const data = {
      __typename: "Query",
      administration: { serverInfo: { version: `${name}-version` } },
    };
    pool
      .intercept({ path: "/nbi/graphql", method: "POST" })
      .reply((req) =>
        headerOf(req, "authorization") === `Bearer ${token}`
          ? { statusCode: 200, data: { data } }
          : { statusCode: 401 },
      )
      .persist();
  };
  const check = (args: Record<string, unknown>) =>
    client.callTool({ name: "check_connection", arguments: args });
  return { client, agent, audit, serve, check };
}

describe("MCP server", () => {
  it("lists read-only tools and offers the profile names", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([
      "list_profiles",
      "check_connection",
      "search_api",
      "describe_type",
      "run_query",
      "audit_devices",
    ]);
    expect(tools.every((t) => t.annotations?.readOnlyHint)).toBe(true);
    expect(tools[1]?.inputSchema).toMatchObject({
      properties: { profile: { enum: ["alpha", "beta"] } },
      required: ["profile"],
    });
  });

  it("list_profiles does not read any secret", async () => {
    const loadConfig = () => Promise.reject(new Error("must not be called"));
    const { client } = await connect({ alpha: { loadConfig }, beta: { loadConfig } });
    const result = await client.callTool({ name: "list_profiles", arguments: {} });
    expect(result.structuredContent).toMatchObject({
      profiles: [
        { name: "alpha", host: "alpha.test", enableWrites: false },
        { name: "beta", host: "beta.test" },
      ],
    });
  });

  it("uses each profile's own address, credentials and token", async () => {
    const { serve, check, audit } = await connect();
    serve("alpha");
    serve("beta");
    // In parallel, to catch state leaking from one profile to the other.
    const [alpha, beta] = await Promise.all([
      check({ profile: "alpha" }),
      check({ profile: "beta" }),
    ]);
    for (const [name, result] of [
      ["alpha", alpha],
      ["beta", beta],
    ] as const) {
      expect(result?.isError).toBeFalsy();
      expect(result?.structuredContent).toMatchObject({
        instance: name,
        baseUrl: `https://${name}.test:8443`,
        serverVersion: `${name}-version`,
        roles: [`${name}-role`],
        tlsVerify: false,
        writesEnabled: false,
      });
    }
    expect(audit.entries.filter((e) => e.instance === "alpha")).toHaveLength(3);
    expect(audit.entries.filter((e) => e.instance === "beta")).toHaveLength(3);
  });

  it.each([[{}], [{ profile: "gamma" }]])(
    "rejects a missing or unknown profile %#",
    async (args) => {
      const { check, audit } = await connect();
      expect((await check(args)).isError).toBe(true);
      expect(audit.entries).toEqual([]);
    },
  );

  it("returns a tool error with the profile name and a hint", async () => {
    const { agent, check } = await connect();
    agent
      .get("https://alpha.test:8443")
      .intercept({ path: TOKEN_PATH, method: "POST" })
      .reply(401, "no");
    const result = await check({ profile: "alpha" });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/\[alpha\].*Hint: Check the client ID/);
  });

  it("a broken profile does not affect others and is retried on the next call", async () => {
    let locked = true;
    const { serve, check } = await connect({
      alpha: {
        loadConfig: () =>
          locked
            ? Promise.reject(new ConfigError("keychain is locked"))
            : source("alpha").loadConfig(),
      },
    });
    serve("alpha");
    serve("beta");
    const failed = await check({ profile: "alpha" });
    expect(JSON.stringify(failed.content)).toContain("[alpha] keychain is locked");
    expect((await check({ profile: "beta" })).isError).toBeFalsy();
    locked = false;
    expect((await check({ profile: "alpha" })).isError).toBeFalsy();
  });
});
