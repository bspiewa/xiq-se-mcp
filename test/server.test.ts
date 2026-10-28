import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { createServer } from "../src/server.js";
import { BASE_URL, makeJwt, MemoryAuditLog, mockHttp, silentLogger } from "./helpers.js";

async function connect() {
  const config = loadConfig({
    XIQSE_HOST: "xiqse.test",
    XIQSE_LABEL: "lab",
    XIQSE_CLIENT_ID: "id",
    XIQSE_CLIENT_SECRET: "secret",
  });
  const { agent, http } = mockHttp();
  const { server } = createServer({
    config,
    logger: silentLogger,
    http,
    audit: new MemoryAuditLog(),
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return { client, pool: agent.get(BASE_URL) };
}

describe("MCP server", () => {
  it("lists check_connection as a read-only tool", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["check_connection"]);
    expect(tools[0]?.annotations?.readOnlyHint).toBe(true);
  });

  it("check_connection reports instance, roles and latency", async () => {
    const { client, pool } = await connect();
    pool
      .intercept({
        path: "/oauth/token/access-token?grant_type=client_credentials",
        method: "POST",
      })
      .reply(200, { access_token: makeJwt({ iat: 0, exp: 3600, roles: ["NBI"] }) });
    pool
      .intercept({ path: "/nbi/graphql", method: "POST" })
      .reply(200, { data: { __typename: "Query" } });
    pool
      .intercept({ path: "/nbi/graphql", method: "POST" })
      .reply(200, { data: { administration: { serverInfo: { version: "26.02.10.41" } } } });

    const result = await client.callTool({ name: "check_connection", arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      instance: "lab",
      baseUrl: BASE_URL,
      serverVersion: "26.02.10.41",
      auth: "oauth",
      roles: ["NBI"],
      tlsVerify: false,
      writesEnabled: false,
    });
  });

  it("check_connection returns a tool error with a hint", async () => {
    const { client, pool } = await connect();
    pool
      .intercept({
        path: "/oauth/token/access-token?grant_type=client_credentials",
        method: "POST",
      })
      .reply(401, "no");

    const result = await client.callTool({ name: "check_connection", arguments: {} });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/\[lab\].*Hint: Check XIQSE_CLIENT_ID/);
  });
});
