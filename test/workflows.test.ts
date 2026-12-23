import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { WAIT } from "../src/changes/workflows.js";
import { loadConfig } from "../src/config.js";
import { Instances, type InstanceSource } from "../src/instances.js";
import { createServer } from "../src/server.js";
import { MemoryAuditLog, silentLogger } from "./helpers.js";
import { EXECUTIONS, PLANTED_SECRETS, WORKFLOWS } from "./mock/fixtures.js";
import {
  MOCK_CLIENT_ID,
  MOCK_CLIENT_SECRET,
  startMockXiqse,
  workflowState,
  type MockXiqse,
} from "./mock/xiqse.js";

/** `run_workflow` through plan_change / apply_change against the fake XIQ-SE. */
const PATH = "/Workflows/Test/Show version";
let mock: MockXiqse;
let client: Client;

beforeAll(async () => {
  Object.assign(WAIT, { pollMs: 1, timeoutMs: 100 });
  mock = await startMockXiqse();
  const source = (label: string, enableWrites: boolean) => ({
    host: "127.0.0.1",
    port: mock.port,
    auth: "oauth" as const,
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
  });
  const sources = new Map<string, InstanceSource>([
    ["wf", source("wf", true)],
    ["ro", source("ro", false)],
  ]);
  const server = createServer(
    new Instances(sources, { logger: silentLogger, audit: new MemoryAuditLog() }),
  );
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  await client.listTools();
});

beforeEach(() => {
  workflowState.runningReads = 0;
});

afterAll(async () => {
  await mock.close();
});

async function call(name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: { profile: "wf", ...args } });
  const text = (result.content as { type: string; text: string }[]).map((c) => c.text).join("\n");
  const data = (result.structuredContent ?? {}) as Record<string, unknown>;
  return { isError: result.isError === true, text, data, all: text + JSON.stringify(data) };
}

const plan = (change: Record<string, unknown> = {}, profile = "wf") =>
  call("plan_change", { profile, change: { action: "run_workflow", workflow: PATH, ...change } });

const starts = () => mock.requests.filter((r) => r.query.startsWith("mutation"));

describe("run_workflow", () => {
  it("plans without starting, then starts and returns the result without secrets", async () => {
    workflowState.runningReads = 2;
    const before = starts().length;
    const planned = await plan({ deviceIp: "192.0.2.1", variables: { lines: 5 } });
    expect(planned.isError, planned.text).toBe(false);
    expect(starts().length).toBe(before);

    const applied = await call("apply_change", { token: planned.data.token });
    expect(starts().length).toBe(before + 1);
    expect(starts().at(-1)?.variables).toEqual({
      input: { id: 10, variables: { lines: 5, devices: "[192.0.2.1]" } },
    });
    // The fixture has one failed activity, so the run is only partly successful.
    expect(applied.data.status, applied.text).toBe("MIXED_RESULTS");
    expect(applied.text).toContain("ExtremeXOS version 33.6.1.14");
    for (const secret of PLANTED_SECRETS) expect(planned.all + applied.all).not.toContain(secret);
  });

  it("does not call a run successful when every activity was skipped", async () => {
    workflowState.runningReads = 0;
    const execution = EXECUTIONS[0]!;
    const results = execution.activityResults;
    execution.activityResults = results.map((a) => ({
      ...a,
      status: "SKIPPED",
      message: "no compatible devices found.",
      deviceResults: [],
    }));
    const planned = await plan({ deviceIp: "192.0.2.1" });
    const applied = await call("apply_change", { token: planned.data.token });
    execution.activityResults = results;
    expect(applied.data.status, applied.text).toBe("NOT_RUN");
    expect(applied.isError).toBe(true);
  });

  it("sends the device as deviceIP to a workflow without a devices list", async () => {
    const workflow = WORKFLOWS[0]!;
    const declared = workflow.variables;
    workflow.variables = declared.filter((v) => v.name !== "devices");
    const planned = await plan({ deviceIp: "192.0.2.1" });
    workflow.variables = declared;
    expect(planned.data.variables).toEqual({
      input: { id: 10, variables: { deviceIP: "192.0.2.1" } },
    });
  });

  it("gives the execution id when the workflow runs longer than the wait", async () => {
    workflowState.runningReads = 1_000_000;
    const planned = await plan();
    const applied = await call("apply_change", { token: planned.data.token });
    expect(applied.isError).toBe(false);
    expect(applied.data.status).toBe("PENDING");
    expect(applied.text).toMatch(/execution\(executionId: \d+\)/);
  });

  it.each([
    [{ workflow: "/Workflows/Other" }, "sees no workflow"],
    [{ workflow: "/Workflows/Test/Unmarked" }, "not marked for MCP"],
    [{ variables: { mcpEnabled: true } }, "set only in XIQ-SE"],
    [{ variables: { nope: 1 } }, "has no input"],
    [{ variables: { devices: "[192.0.2.250]" } }, "has no input"],
    [{ variables: { password: "x" } }, "looks like a secret"],
    [{ deviceIp: "192.0.2.250" }, "No managed device"],
  ])("refuses %j", async (change, message) => {
    const planned = await plan(change);
    expect(planned.isError).toBe(true);
    expect(planned.text).toContain(message);
  });

  it("refuses a read-only profile", async () => {
    const planned = await plan({}, "ro");
    expect(planned.text).toContain("Writes are disabled");
  });

  it("does not start a workflow unmarked after the plan", async () => {
    const planned = await plan();
    const marker = WORKFLOWS[0]!.inputs[0]!.inputs.find((i) => i.name === "mcpEnabled")!;
    const before = starts().length;
    marker.value = "false";
    const applied = await call("apply_change", { token: planned.data.token });
    marker.value = "true";
    expect(applied.text).toContain("Nothing was started");
    expect(starts().length).toBe(before);
  });

  it("does not start a workflow that changed since the plan", async () => {
    const planned = await plan();
    const before = starts().length;
    WORKFLOWS[0]!.version += 1;
    const applied = await call("apply_change", { token: planned.data.token });
    WORKFLOWS[0]!.version -= 1;
    expect(applied.text).toContain("changed since the plan");
    expect(starts().length).toBe(before);
  });
});
