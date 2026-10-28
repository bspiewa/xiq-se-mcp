import { describe, expect, it } from "vitest";
import { BasicAuth, decodeJwtClaims, OAuthClientCredentials } from "../src/nbi/auth.js";
import { NbiError } from "../src/nbi/errors.js";
import { BASE_URL, headerOf, makeJwt, MemoryAuditLog, mockHttp, silentLogger } from "./helpers.js";

const TOKEN_PATH = "/oauth/token/access-token?grant_type=client_credentials";

function setup(now: { value: number }) {
  const { agent, http } = mockHttp();
  const audit = new MemoryAuditLog();
  const auth = new OAuthClientCredentials({
    baseUrl: BASE_URL,
    clientId: "id",
    clientSecret: "secret",
    label: "lab",
    http,
    audit,
    logger: silentLogger,
    now: () => now.value,
  });
  return { pool: agent.get(BASE_URL), audit, auth };
}

describe("BasicAuth", () => {
  it("builds a Basic header", async () => {
    const header = await new BasicAuth("admin", "pw").authorizationHeader();
    expect(header).toBe("Basic " + Buffer.from("admin:pw").toString("base64"));
  });
});

describe("decodeJwtClaims", () => {
  it("reads claims and tolerates garbage", () => {
    expect(decodeJwtClaims(makeJwt({ exp: 10, roles: ["a"] }))).toEqual({ exp: 10, roles: ["a"] });
    expect(decodeJwtClaims("not-a-jwt")).toEqual({});
    expect(decodeJwtClaims("a.!!!.c")).toEqual({});
  });
});

describe("OAuthClientCredentials", () => {
  it("fetches a token with client credentials and caches it", async () => {
    const now = { value: 1_000_000 };
    const { pool, audit, auth } = setup(now);
    const token = makeJwt({ iat: 100, exp: 100 + 3600, roles: ["NBI", "Admin"] });
    let authHeader: unknown;
    pool
      .intercept({ path: TOKEN_PATH, method: "POST" })
      .reply(200, (req) => {
        authHeader = headerOf(req, "authorization");
        return { access_token: token };
      })
      .times(1);

    expect(await auth.authorizationHeader()).toBe(`Bearer ${token}`);
    expect(await auth.authorizationHeader()).toBe(`Bearer ${token}`); // cached, no 2nd request
    expect(authHeader).toBe("Basic " + Buffer.from("id:secret").toString("base64"));
    expect(auth.info()).toEqual({
      kind: "oauth",
      roles: ["NBI", "Admin"],
      tokenExpiresAt: new Date(1_000_000 + 3_600_000).toISOString(),
    });
    expect(audit.entries).toHaveLength(1);
    expect(audit.entries[0]).toMatchObject({ kind: "auth", status: "ok", httpStatus: 200 });
    expect(JSON.stringify(audit.entries)).not.toContain(token);
  });

  it("renews at 90% of the token lifetime", async () => {
    const now = { value: 0 };
    const { pool, auth } = setup(now);
    const first = makeJwt({ iat: 0, exp: 1000, n: 1 });
    const second = makeJwt({ iat: 0, exp: 1000, n: 2 });
    pool.intercept({ path: TOKEN_PATH, method: "POST" }).reply(200, { access_token: first });
    pool.intercept({ path: TOKEN_PATH, method: "POST" }).reply(200, { access_token: second });

    expect(await auth.authorizationHeader()).toBe(`Bearer ${first}`);
    now.value = 899_000;
    expect(await auth.authorizationHeader()).toBe(`Bearer ${first}`);
    now.value = 900_000;
    expect(await auth.authorizationHeader()).toBe(`Bearer ${second}`);
  });

  it("shares one token request between concurrent callers", async () => {
    const { pool, auth } = setup({ value: 0 });
    const token = makeJwt({ iat: 0, exp: 1000 });
    pool
      .intercept({ path: TOKEN_PATH, method: "POST" })
      .reply(200, { access_token: token })
      .times(1);

    const headers = await Promise.all([auth.authorizationHeader(), auth.authorizationHeader()]);
    expect(headers).toEqual([`Bearer ${token}`, `Bearer ${token}`]);
  });

  it("maps rejected credentials to an auth error and audits it", async () => {
    const { pool, audit, auth } = setup({ value: 0 });
    pool.intercept({ path: TOKEN_PATH, method: "POST" }).reply(401, "Unauthorized");

    const error = await auth.authorizationHeader().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NbiError);
    expect((error as NbiError).kind).toBe("auth");
    expect((error as NbiError).hint).toMatch(/Client API Access/);
    expect(audit.entries[0]).toMatchObject({ kind: "auth", status: "auth_error", httpStatus: 401 });
  });

  it("rejects a response without access_token", async () => {
    const { pool, auth } = setup({ value: 0 });
    pool.intercept({ path: TOKEN_PATH, method: "POST" }).reply(200, { token_type: "Bearer" });
    await expect(auth.authorizationHeader()).rejects.toThrow(/no access_token/);
  });
});
