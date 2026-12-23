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
import { CREDENTIAL, DEVICES, END_SYSTEMS, EXECUTIONS, WORKFLOWS, SITES } from "./fixtures.js";
import { mockPolicy, policyRoot, type MockPolicy } from "./policy.js";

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

interface ServiceDefinitionState {
  definitionId: number;
  definitionName: string;
  status: string;
  message: string | null;
  serviceApplicationConfig: {
    dbId: number;
    name: string;
    serviceVlanData: { vlanId: number; name: string; vrfId: number }[];
    fabricLocalL2ServiceData: { dbId: number; name: string; vlanId: number; isid: number }[];
  }[];
}

interface ServiceDefinitionInput {
  definitionId: number | string;
  serviceApplicationConfig: {
    mutationType?: string;
    applications: {
      id?: number | string;
      name?: string;
      vlanConfig?: {
        mutationType: string;
        vlans: { vid: number; name?: string; vrfId?: number }[];
      };
      l2ServiceConfig?: {
        mutationType: string;
        l2Services: {
          id?: number | string;
          name?: string;
          vlanId?: number;
          isId?: number;
        }[];
      };
    }[];
  };
}

/** Service Definition id -> its applications. Each mock server gets its own copy. */
function serviceDefinitions() {
  const list: ServiceDefinitionState[] = [
    {
      definitionId: 7,
      definitionName: "Campus",
      status: "SUCCESS",
      message: null,
      serviceApplicationConfig: [
        {
          dbId: 71,
          name: "Data",
          serviceVlanData: [
            { vlanId: 10, name: "Users", vrfId: 1 },
            { vlanId: 20, name: "Voice", vrfId: 1 },
          ],
          fabricLocalL2ServiceData: [{ dbId: 700, name: "Voice-I-SID", vlanId: 20, isid: 100020 }],
        },
        {
          dbId: 72,
          name: "Guest",
          serviceVlanData: [{ vlanId: 10, name: "Users", vrfId: 1 }],
          fabricLocalL2ServiceData: [],
        },
      ],
    },
  ];
  return list;
}

/** Workflow executions started on any mock; tests set how long they stay "running". */
export const workflowState = { runningReads: 0, runs: new Map<number, { reads: number }>() };

function rootValue(devices: typeof DEVICES, policy: MockPolicy) {
  const state = groups();
  const definitions = serviceDefinitions();
  let nextId = 1000;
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
    policy: policyRoot(policy),
    administration: {
      serverInfo: { version: MOCK_VERSION },
      defaultV3Credential: CREDENTIAL,
    },
    network: {
      devices,
      sites: SITES,
      device: ({ ip }: { ip?: string }) => devices.find((d) => d.ip === ip) ?? null,
      rediscoverDevices: ({ input }: { input: { devices: { ipAddress: string }[] } }) =>
        perDevice(input.devices.map((d) => d.ipAddress)),
      allServiceDefinitions: () => definitions,
      createServiceDefinition: ({ input }: { input: { definitionName: string } }) => {
        if (definitions.some((d) => d.definitionName === input.definitionName)) {
          return failed("Service Definition exists");
        }
        definitions.push({
          definitionId: nextId++,
          definitionName: input.definitionName,
          status: "SUCCESS",
          message: null,
          serviceApplicationConfig: [],
        });
        return done;
      },
      updateServiceDefinition: ({ input }: { input: ServiceDefinitionInput }) => {
        const def = definitions.find((d) => d.definitionId === Number(input.definitionId));
        if (!def) return failed("Service Definition not found");
        const config = input.serviceApplicationConfig;
        for (const { id, name, vlanConfig, l2ServiceConfig } of config.applications) {
          if (config.mutationType === "ADD") {
            if (def.serviceApplicationConfig.some((a) => a.name === name)) {
              return failed("Service application exists");
            }
            def.serviceApplicationConfig.push({
              dbId: nextId++,
              name: name ?? "",
              serviceVlanData: [],
              fabricLocalL2ServiceData: [],
            });
            continue;
          }
          const app = def.serviceApplicationConfig.find((a) => a.dbId === Number(id));
          if (!app) return failed("Service application not found");
          for (const { vid, name: vlanName, vrfId } of vlanConfig?.vlans ?? []) {
            const index = app.serviceVlanData.findIndex((v) => v.vlanId === vid);
            const type = vlanConfig?.mutationType;
            if (type === "REMOVE") {
              if (index < 0) return failed("VLAN not found");
              app.serviceVlanData.splice(index, 1);
            } else if (type === "ADD") {
              if (index >= 0) return failed("VLAN exists");
              app.serviceVlanData.push({ vlanId: vid, name: vlanName ?? "", vrfId: 1 });
            } else if (type === "UPDATE") {
              const vlan = app.serviceVlanData[index];
              if (!vlan) return failed("VLAN not found");
              vlan.name = vlanName ?? vlan.name;
              // As on XIQ-SE: a field that is not sent keeps its value.
              vlan.vrfId = vrfId ?? vlan.vrfId;
            }
          }
          for (const service of l2ServiceConfig?.l2Services ?? []) {
            const type = l2ServiceConfig?.mutationType;
            const existing = app.fabricLocalL2ServiceData.find(
              (l) => l.dbId === Number(service.id),
            );
            if (type === "ADD") {
              if (app.fabricLocalL2ServiceData.some((l) => l.isid === service.isId)) {
                return failed("I-SID exists");
              }
              if (!app.serviceVlanData.some((v) => v.vlanId === service.vlanId)) {
                return failed("VLAN not found for the service");
              }
              app.fabricLocalL2ServiceData.push({
                dbId: nextId++,
                name: service.name ?? "",
                vlanId: service.vlanId ?? 0,
                isid: service.isId ?? 0,
              });
            } else if (type === "REMOVE") {
              if (!existing) return failed("L2 service not found");
              app.fabricLocalL2ServiceData.splice(
                app.fabricLocalL2ServiceData.indexOf(existing),
                1,
              );
            } else if (type === "UPDATE") {
              if (!existing) return failed("L2 service not found");
              existing.name = service.name ?? existing.name;
              existing.vlanId = service.vlanId ?? existing.vlanId;
            }
          }
        }
        return done;
      },
    },
    accessControl: {
      allSwitches: devices
        .filter((d) => d.ip !== "192.0.2.2")
        .map((d) => ({ key: d.ip, value: { nacApplianceGroup: "Default" } })),
      enforcePreviewForAllEngines: [{ key: "192.0.2.7", value: "No configuration changes." }],
      enforcePreviewByEngineIp: () => ["No configuration changes."],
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
      execution: ({ executionId }: { executionId: number | string }) => {
        const found = EXECUTIONS.find((e) => e.executionId === Number(executionId));
        if (found) return found;
        // Started through the mutation below: "running" for the first `runningReads` reads.
        const run = workflowState.runs.get(Number(executionId));
        if (!run) return null;
        const running = run.reads++ < workflowState.runningReads;
        return {
          executionId,
          status: running ? "RUNNING" : "COMPLETED",
          message: "",
          activityResults: running ? [] : EXECUTIONS[0]!.activityResults,
        };
      },
      allWorkflows: WORKFLOWS,
      workflow: ({ id }: { id: number | string }) =>
        WORKFLOWS.find((w) => w.id === Number(id)) ?? null,
      startWorkflow: () => {
        const executionId = 100 + workflowState.runs.size;
        workflowState.runs.set(executionId, { reads: 0 });
        return { status: "SUCCESS", message: "", errorCode: 0, executionId };
      },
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
  /** The fake policy domains; tests read and tamper with them. */
  policy: MockPolicy;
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
  const policy = mockPolicy();
  const root = rootValue(options.devices ?? DEVICES, policy);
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
    policy,
    tokensIssued: () => issued,
    revokeTokens: () => validTokens.clear(),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
