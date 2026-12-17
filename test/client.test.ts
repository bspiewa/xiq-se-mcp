import { describe, expect, it } from "vitest";
import { BasicAuth, type AuthProvider } from "../src/nbi/auth.js";
import { assertMutationSuccess, NbiClient, operationKind } from "../src/nbi/client.js";
import { NbiError } from "../src/nbi/errors.js";
import { BASE_URL, headerOf, MemoryAuditLog, mockHttp, silentLogger } from "./helpers.js";

function setup(auth: AuthProvider = new BasicAuth("admin", "pw")) {
  const { agent, http } = mockHttp();
  const audit = new MemoryAuditLog();
  const client = new NbiClient({
    baseUrl: BASE_URL,
    label: "lab",
    auth,
    http,
    audit,
    logger: silentLogger,
  });
  return { pool: agent.get(BASE_URL), audit, client };
}

const GQL = { path: "/nbi/graphql", method: "POST" } as const;

describe("operationKind", () => {
  it.each([
    ["{ network { devices { ip } } }", "query"],
    ["query Q { a }", "query"],
    ["# comment mentioning mutation\nquery Q { a }", "query"],
    ["  mutation M { b }", "mutation"],
  ])("%s -> %s", (doc, kind) => {
    expect(operationKind(doc)).toBe(kind);
  });
});

describe("NbiClient.query", () => {
  it("sends query and variables as JSON and returns data", async () => {
    const { pool, audit, client } = setup();
    let sent: unknown;
    pool.intercept(GQL).reply(200, (req) => {
      sent = JSON.parse(req.body as string);
      return { data: { network: { device: { ip: "10.0.0.1" } } } };
    });

    const doc = "query Dev($ip: String!) { network { device(ip: $ip) { ip } } }";
    const data = await client.query<{ network: { device: { ip: string } } }>(
      doc,
      { ip: "10.0.0.1" },
      "Dev",
    );

    expect(data.network.device.ip).toBe("10.0.0.1");
    expect(sent).toEqual({ query: doc, variables: { ip: "10.0.0.1" }, operationName: "Dev" });
    expect(audit.entries[0]).toMatchObject({
      instance: "lab",
      kind: "query",
      operationName: "Dev",
      variables: { ip: "10.0.0.1" },
      status: "ok",
      httpStatus: 200,
    });
  });

  it("maps GraphQL errors (HTTP 200) to NbiError kind graphql", async () => {
    const { pool, audit, client } = setup();
    pool.intercept(GQL).reply(200, {
      data: null,
      errors: [{ message: "Field 'foo' undefined", path: ["network", "foo"] }],
    });

    const error = (await client.query("{ network { foo } }").catch((e: unknown) => e)) as NbiError;
    expect(error.kind).toBe("graphql");
    expect(error.message).toContain("Field 'foo' undefined (at network.foo)");
    expect(audit.entries[0]).toMatchObject({ status: "graphql_error" });
  });

  it("maps HTTP errors and non-JSON bodies", async () => {
    const { pool, client } = setup();
    pool.intercept(GQL).reply(500, "<html>Internal error</html>");
    pool.intercept(GQL).reply(200, "<html>login page</html>");

    await expect(client.query("{ a }")).rejects.toMatchObject({
      kind: "http",
      details: { httpStatus: 500 },
    });
    await expect(client.query("{ a }")).rejects.toMatchObject({ kind: "protocol" });
  });

  it("gives a capability hint on 403", async () => {
    const { pool, client } = setup();
    pool.intercept(GQL).reply(403, "Forbidden");
    await expect(client.query("{ a }")).rejects.toMatchObject({
      kind: "auth",
      details: { hint: expect.stringMatching(/Northbound Interface/) },
    });
  });

  it("renews credentials and retries once on 401", async () => {
    let invalidations = 0;
    const auth: AuthProvider = {
      authorizationHeader: async () => `Bearer t${invalidations}`,
      invalidate: () => {
        invalidations++;
      },
      info: () => ({ kind: "oauth" }),
    };
    const { pool, client } = setup(auth);
    const seen: string[] = [];
    pool.intercept(GQL).reply(401, (req) => {
      seen.push(headerOf(req, "authorization") ?? "");
      return "expired";
    });
    pool.intercept(GQL).reply(200, (req) => {
      seen.push(headerOf(req, "authorization") ?? "");
      return { data: { ok: true } };
    });

    await expect(client.query("{ ok }")).resolves.toEqual({ ok: true });
    expect(seen).toEqual(["Bearer t0", "Bearer t1"]);
  });

  it("gives up after a second 401", async () => {
    const { pool, client } = setup();
    pool.intercept(GQL).reply(401, "no").times(2);
    await expect(client.query("{ ok }")).rejects.toMatchObject({ kind: "auth" });
  });

  it("reports network failures with a hint", async () => {
    const { pool, audit, client } = setup();
    pool
      .intercept(GQL)
      .replyWithError(Object.assign(new Error("connect"), { code: "ECONNREFUSED" }));

    await expect(client.query("{ a }")).rejects.toMatchObject({
      kind: "network",
      details: { hint: expect.stringMatching(/Check the port/) },
    });
    expect(audit.entries[0]).toMatchObject({ status: "network_error" });
  });

  it("redacts secret-looking variables in the audit log", async () => {
    const { pool, audit, client } = setup();
    pool.intercept(GQL).reply(200, { data: { ok: true } });
    await client.query("mutation M($password: String) { ok }", { password: "p", mac: "00:11" });
    expect(audit.entries[0]).toMatchObject({
      kind: "mutation",
      variables: { password: "[redacted]", mac: "00:11" },
    });
  });
});

describe("assertMutationSuccess", () => {
  it("accepts SUCCESS and rejects anything else", () => {
    expect(() => assertMutationSuccess({ status: "SUCCESS" }, "Add MAC")).not.toThrow();
    expect(() =>
      assertMutationSuccess({ status: "ERROR", message: "no group" }, "Add MAC"),
    ).toThrow("Add MAC failed (ERROR): no group");
    expect(() => assertMutationSuccess(null, "Add MAC")).toThrow(/no result/);
  });
});
