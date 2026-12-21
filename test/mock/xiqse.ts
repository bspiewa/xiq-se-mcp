/**
 * A fake XIQ-SE for tests: a real HTTPS server (self-signed certificate) that
 * speaks just enough of the NBI: OAuth token, `schema.idl` and `/nbi/graphql`.
 * Queries are executed by graphql-js against a hand-written schema and fixtures,
 * so the whole stack (fetch, TLS options, auth, guard, audit) runs for real.
 *
 * It also reproduces behaviour seen on real instances that graphql-js alone would
 * not show: the HTML login page on 401, the 600 s token without `expires_in`, and
 * "Internal Server Error" for a declared variable that gets no value.
 *
 * Python analogy: a tiny Flask app started in a pytest fixture on a random port.
 */
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { graphql, Kind, parse, visit } from "graphql";
import { generate } from "selfsigned";
import { parseSchema } from "../../src/schema/load.js";
import { makeJwt } from "../helpers.js";
import { CREDENTIAL, DEVICES, END_SYSTEMS, EXECUTIONS } from "./fixtures.js";

export const MOCK_CLIENT_ID = "mock-client";
export const MOCK_CLIENT_SECRET = "mock-secret";
export const MOCK_VERSION = "26.11.10.77-mock";

const SDL =
  readFileSync(new URL("./schema.graphql", import.meta.url), "utf8") +
  // The real schema.idl has a few types with an empty body, which is invalid GraphQL.
  "\ntype Placeholder {\n}\n";
const schema = parseSchema(SDL);

const INTERNAL_ERROR = "Internal Server Error(s) while executing query";

/** Group name -> type and members. Each mock server gets its own copy. */
function groups() {
  return new Map([
    ["Printers", { type: "MAC", members: new Set(["00:00:5E:00:53:00"]) }],
    ["Guests", { type: "MAC", members: new Set<string>() }],
    ["Admins", { type: "USERNAME", members: new Set<string>() }],
  ]);
}

function rootValue(devices: typeof DEVICES) {
  const state = groups();
  const done = { status: "SUCCESS", message: "", errorCode: 0 };
  const failed = (message: string) => ({ status: "ERROR", message, errorCode: 1 });
  const info = (name: string) => {
    const group = state.get(name);
    // Seen on 26.11: valueCount stays 0 although the group has members.
    return group ? { name, type: group.type, valueCount: 0 } : null;
  };
  const fullGroup = (name: string) => {
    const group = state.get(name);
    return group ? { name, typeStr: group.type, values: [...group.members] } : null;
  };
  /** A device that is down fails, so several devices can give MIXED_RESULTS. */
  const perDevice = (ips: string[]) => {
    const results = ips.map((ipAddress) => {
      const up = devices.find((d) => d.ip === ipAddress)?.up;
      return { ipAddress, status: up ? "SUCCESS" : "ERROR", message: up ? "" : "unreachable" };
    });
    const ok = results.filter((r) => r.status === "SUCCESS").length;
    const status = ok === results.length ? "SUCCESS" : ok === 0 ? "ERROR" : "MIXED_RESULTS";
    return { status, message: "", errorCode: 0, results };
  };
  // graphql-js calls a function-valued property with the field's arguments.
  return {
    administration: {
      serverInfo: { version: MOCK_VERSION },
      defaultV3Credential: CREDENTIAL,
    },
    network: {
      devices,
      device: ({ ip }: { ip?: string }) => devices.find((d) => d.ip === ip) ?? null,
      rediscoverDevices: ({ input }: { input: { devices: { ipAddress: string }[] } }) =>
        perDevice(input.devices.map((d) => d.ipAddress)),
    },
    accessControl: {
      endSystems: ({
        firstResult = 0,
        maxResults = 100,
      }: {
        firstResult?: number;
        maxResults?: number;
      }) => ({
        success: true,
        count: END_SYSTEMS.length,
        endSystems: END_SYSTEMS.slice(firstResult, firstResult + maxResults),
      }),
      endSystemByMac: ({ macAddress }: { macAddress?: string }) => {
        if (!macAddress) throw new Error(INTERNAL_ERROR);
        const endSystem = END_SYSTEMS.find((e) => e.macAddress === macAddress) ?? null;
        return { success: endSystem !== null, endSystem };
      },
      groupInfoByName: ({ name }: { name: string }) => info(name),
      // Seen on 26.11: null even for a MAC that is in a group.
      endSystemInGroups: () => null,
      group: ({ name }: { name: string }) => fullGroup(name),
      allGroups: () => [...state.keys()].map(fullGroup),
      addMACToEndSystemGroup: ({ input }: { input: { group: string; value: string } }) => {
        const group = state.get(input.group);
        if (!group) return failed("no such group");
        group.members.add(input.value);
        return done;
      },
      removeMACFromEndSystemGroup: ({ input }: { input: { group: string; value: string } }) =>
        state.get(input.group)?.members.delete(input.value) ? done : failed("not a member"),
      reauthenticate: () => done,
    },
    inventory: {
      createArchive: ({
        input,
      }: {
        input: { archives: { id?: number | string; ipAddress: string }[] };
      }) => {
        // Seen on 26.11: without an id the call fails, yet each result says SUCCESS.
        if (input.archives.some((a) => a.id === undefined)) {
          const results = input.archives.map(({ ipAddress }) => ({
            ipAddress,
            status: "SUCCESS",
            message: "Not found",
          }));
          return { status: "ERROR", message: "not found", errorCode: 0, results };
        }
        return perDevice(input.archives.map((a) => a.ipAddress));
      },
    },
    workflows: {
      completedExecutions: EXECUTIONS,
      // `Long` is a custom scalar here, so the value may arrive as a string.
      execution: ({ executionId }: { executionId: number | string }) =>
        EXECUTIONS.find((e) => e.executionId === Number(executionId)) ?? null,
    },
  };
}

/** True if the document declares a variable that has no default and no value. */
function hasUnsetVariable(query: string, variables: Record<string, unknown>): boolean {
  let unset = false;
  try {
    visit(parse(query), {
      [Kind.VARIABLE_DEFINITION]: (node) => {
        if (!node.defaultValue && !(node.variable.name.value in variables)) unset = true;
      },
    });
  } catch {
    // A syntax error is reported by graphql() below.
  }
  return unset;
}

export interface MockOptions {
  /** Replace the default inventory, e.g. with `manyDevices(500)`. */
  devices?: typeof DEVICES;
}

export interface MockXiqse {
  port: number;
  /** Every GraphQL request body the server received (to check what was really sent). */
  requests: { query: string; variables?: unknown }[];
  /** How many tokens were handed out. */
  tokensIssued(): number;
  /** Forget all tokens, like a restart of XIQ-SE: the next request gets a 401. */
  revokeTokens(): void;
  close(): Promise<void>;
}

export async function startMockXiqse(options: MockOptions = {}): Promise<MockXiqse> {
  const pems = await generate([{ name: "commonName", value: "localhost" }], {
    notAfterDate: new Date(Date.now() + 86_400_000),
    keySize: 2048,
    algorithm: "sha256",
  });
  const root = rootValue(options.devices ?? DEVICES);
  const requests: MockXiqse["requests"] = [];
  const validTokens = new Set<string>();
  let issued = 0;

  function issueToken(): string {
    const iat = Math.floor(Date.now() / 1000);
    const token = makeJwt({ iat, exp: iat + 600, jti: ++issued, roles: ["NetSightUser"] });
    validTokens.add(`Bearer ${token}`);
    return token;
  }

  const server: Server = createServer({ key: pems.private, cert: pems.cert }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      void handle(
        req.method ?? "",
        req.url ?? "",
        req.headers.authorization,
        Buffer.concat(chunks),
      );
    });

    async function handle(method: string, url: string, auth: string | undefined, body: Buffer) {
      const send = (status: number, payload: string, type = "application/json") => {
        res.writeHead(status, { "content-type": type });
        res.end(payload);
      };
      const loginPage = () => send(401, "<html>login</html>", "text/html");

      if (method === "POST" && url.startsWith("/oauth/token/access-token")) {
        const expected =
          "Basic " + Buffer.from(`${MOCK_CLIENT_ID}:${MOCK_CLIENT_SECRET}`).toString("base64");
        if (auth !== expected) return loginPage();
        return send(200, JSON.stringify({ access_token: issueToken(), token_type: "bearer" }));
      }
      if (!auth || !validTokens.has(auth)) return loginPage();
      if (method === "GET" && url === "/nbi/graphql/schema.idl")
        return send(200, SDL, "text/plain");
      if (method === "POST" && url === "/nbi/graphql") {
        const request = JSON.parse(body.toString("utf8")) as {
          query: string;
          variables?: Record<string, unknown>;
        };
        requests.push({ query: request.query, variables: request.variables });
        if (hasUnsetVariable(request.query, request.variables ?? {})) {
          return send(200, JSON.stringify({ errors: [{ message: INTERNAL_ERROR }] }));
        }
        const result = await graphql({
          schema,
          source: request.query,
          rootValue: root,
          variableValues: request.variables,
        });
        return send(200, JSON.stringify(result));
      }
      return send(404, "not found", "text/plain");
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    requests,
    tokensIssued: () => issued,
    revokeTokens: () => validTokens.clear(),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
