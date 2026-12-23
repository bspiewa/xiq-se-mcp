/**
 * `run_workflow`: start a XIQ-SE workflow and wait for its result.
 *
 * A workflow is a script that can do anything, and nothing here can check what it
 * does. So only workflows marked in XIQ-SE can be run: a variable `mcpEnabled` with
 * the value `true`. The NBI cannot edit workflows, so this server cannot set it.
 */
import { z } from "zod";
import type { NbiClient } from "../nbi/client.js";
import { isSecretName, redactResult } from "../schema/secrets.js";
import { ChangeRefused, type PreparedChange } from "./plans.js";

export const workflowChangeSchema = z.strictObject({
  action: z.literal("run_workflow"),
  workflow: z.string().min(1).max(512).describe("Full path, e.g. /Workflows/My Report"),
  deviceIp: z
    .union([z.ipv4(), z.ipv6()])
    .optional()
    .describe("Managed device the workflow runs for"),
  variables: z
    .record(z.string(), z.union([z.string().max(2000), z.number(), z.boolean()]))
    .optional()
    .describe("Workflow inputs by name; passwords and keys are refused"),
});

type WorkflowChange = z.infer<typeof workflowChangeSchema>;

/** How long `apply_change` waits. MCP clients give up on a tool call after about 60 s. */
export const WAIT = { pollMs: 2_000, timeoutMs: 45_000 };

/** The variable that makes a workflow available here. */
export const MARKER = "mcpEnabled";

const MAX_OUTPUT_CHARS = 2_000;
const FAILED = new Set(["FAILED", "CANCELED", "TIMEDOUT"]);
const RUNNING = new Set(["PENDING", "RUNNING", "DEPLOYING"]);

const LIST_QUERY =
  "query PlanWorkflows { workflows { allWorkflows { id path variables { name value } " +
  "inputs { inputs { name value } } } } }";
const WORKFLOW_QUERY =
  "query PlanWorkflow($id: Long!) { workflows { workflow(id: $id) { id path description version enabled " +
  "inputs { inputs { name type displayType required value } } variables { name value } activities { name activityType } } } }";
const START_MUTATION =
  "mutation RunWorkflow($input: StartWorkflowInput!) { workflows { startWorkflow(input: $input) { " +
  "status message errorCode executionId } } }";
const EXECUTION_QUERY =
  "query WorkflowResult($id: Long!) { workflows { execution(executionId: $id) { status message " +
  "activityResults { name status message output deviceResults { deviceIP status message output } } } } }";

interface Input {
  name: string;
  type: string | null;
  displayType: string | null;
  required: boolean | null;
  value: string | null;
}

interface Workflow {
  id: number;
  path: string;
  description: string | null;
  version: number | null;
  enabled: boolean | null;
  inputs: ({ inputs: (Input | null)[] | null } | null)[] | null;
  variables: ({ name: string; value: string | null } | null)[] | null;
  activities: ({ name: string | null; activityType: string | null } | null)[] | null;
}

interface Result {
  status: string | null;
  message: string | null;
  output?: unknown;
}

interface Execution {
  status: string | null;
  message: string | null;
  activityResults: ((Result & { deviceResults: (Result | null)[] | null }) | null)[] | null;
}

interface Started {
  workflows: {
    startWorkflow: {
      status: string | null;
      message: string | null;
      errorCode: number | null;
      executionId: number | string | null;
    } | null;
  };
}

function inputsOf(workflow: Pick<Workflow, "inputs">): Input[] {
  return (workflow.inputs ?? []).flatMap((s) => s?.inputs ?? []).filter((i) => i !== null);
}

/** The GUI keeps a default in the input or in the variable, so look at both. */
function isMarked(workflow: Pick<Workflow, "inputs" | "variables">): boolean {
  const value =
    inputsOf(workflow).find((i) => i.name === MARKER)?.value ||
    workflow.variables?.find((v) => v?.name === MARKER)?.value;
  return value?.trim().toLowerCase() === "true";
}

async function readWorkflow(client: NbiClient, path: string): Promise<Workflow> {
  const list = await client.query<{
    workflows: { allWorkflows: (Workflow | null)[] | null };
  }>(LIST_QUERY);
  const all = (list.workflows.allWorkflows ?? []).filter((w) => w !== null);
  const found = all.find((w) => w.path === path);
  if (!found || !isMarked(found)) {
    const marked = all.filter(isMarked).map((w) => w.path);
    throw new ChangeRefused(
      `${found ? `Workflow "${path}" is not marked for MCP` : `This account sees no workflow "${path}"`}. ` +
        `Marked workflows: ${marked.join(", ") || "none"}. To mark one, the user adds a variable ` +
        `"${MARKER}" (Boolean, value true) to it in the XIQ-SE GUI (a system workflow has to be copied with Save As first).`,
    );
  }
  const data = await client.query<{ workflows: { workflow: Workflow | null } }>(WORKFLOW_QUERY, {
    id: found.id,
  });
  if (!data.workflows.workflow) throw new ChangeRefused(`Cannot read workflow "${path}".`);
  return data.workflows.workflow;
}

/** Cut long outputs *after* redaction, so that a cut cannot hide a secret from the filter. */
function shorten(value: unknown): unknown {
  if (typeof value === "string") {
    return value.length > MAX_OUTPUT_CHARS
      ? `${value.slice(0, MAX_OUTPUT_CHARS)}… [cut, ${value.length} characters]`
      : value;
  }
  if (Array.isArray(value)) return value.map(shorten);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shorten(v)]));
}

/** An execution can be COMPLETED while one activity failed, so look at both. */
function outcome(execution: Execution): string {
  if (FAILED.has(execution.status ?? "")) return "ERROR";
  const activities = execution.activityResults ?? [];
  // XIQ-SE reports COMPLETED even when it skipped everything, e.g. for a device of the wrong OS.
  if (activities.length > 0 && activities.every((a) => a?.status === "SKIPPED")) return "NOT_RUN";
  const results = activities.flatMap((a) => [a, ...(a?.deviceResults ?? [])]);
  return results.some((r) => FAILED.has(r?.status ?? "")) ? "MIXED_RESULTS" : "SUCCESS";
}

async function waitForResult(client: NbiClient, executionId: number | string) {
  const follow =
    `Read it later with run_query: workflows { execution(executionId: ${executionId}) ` +
    "{ status activityResults { name status message output } } }.";
  const deadline = Date.now() + WAIT.timeoutMs;
  let execution: Execution | null;
  try {
    for (;;) {
      const data = await client.query<{ workflows: { execution: Execution | null } }>(
        EXECUTION_QUERY,
        { id: executionId },
      );
      execution = data.workflows.execution;
      // No record yet counts as still running.
      if (execution && !RUNNING.has(execution.status ?? "")) break;
      if (Date.now() + WAIT.pollMs > deadline) break;
      await new Promise((resolve) => setTimeout(resolve, WAIT.pollMs));
    }
  } catch (err) {
    // The workflow has started: report that, not a failed change.
    return {
      status: "PENDING",
      message: `Execution ${executionId} started, but its result could not be read: ${(err as Error).message}. ${follow}`,
      results: { executionId },
    };
  }
  if (!execution || RUNNING.has(execution.status ?? "")) {
    return {
      status: "PENDING",
      message: `Execution ${executionId} is still running. ${follow}`,
      results: { executionId },
    };
  }
  return {
    status: outcome(execution),
    message: `Execution ${executionId} ended as ${execution.status ?? "unknown"}.`,
    results: { executionId, ...(shorten(redactResult(execution)) as object) },
  };
}

export async function prepareWorkflowRun(
  client: NbiClient,
  change: WorkflowChange,
): Promise<PreparedChange> {
  const workflow = await readWorkflow(client, change.workflow);
  if (workflow.enabled === false) throw new ChangeRefused("The workflow is disabled in XIQ-SE.");

  const inputs = inputsOf(workflow);
  // The model may set inputs only. Other variables steer the script (e.g. which child
  // workflow it starts, or its device list), and the author did not offer them.
  const offered = new Set(inputs.map((i) => i.name));
  for (const name of Object.keys(change.variables ?? {})) {
    if (name === MARKER) throw new ChangeRefused(`"${MARKER}" is set only in XIQ-SE.`);
    const displayType = inputs.find((i) => i.name === name)?.displayType;
    if (isSecretName(name) || isSecretName(displayType ?? "")) {
      throw new ChangeRefused(
        `"${name}" looks like a secret, which must not pass through the chat. Run this workflow in the XIQ-SE GUI.`,
      );
    }
    if (!offered.has(name)) {
      const known = inputs.map((i) => i.name).join(", ") || "none";
      throw new ChangeRefused(`The workflow has no input "${name}". Its inputs: ${known}.`);
    }
  }

  const variables = { ...change.variables };
  if (change.deviceIp !== undefined) {
    // Device workflows declare a `devices` list, written as "[ip,ip]" without quotes.
    if (workflow.variables?.some((v) => v?.name === "devices"))
      variables.devices = `[${change.deviceIp}]`;
    else variables.deviceIP = change.deviceIp;
  }

  const missing = inputs
    .filter((i) => i.required && !i.value && variables[i.name] === undefined)
    .map((i) => i.name);
  const input = { id: workflow.id, variables };

  return {
    summary: `Run workflow "${workflow.path}"${change.deviceIp ? ` for ${change.deviceIp}` : ""}.`,
    warnings: [
      "A workflow is a script: it can change devices, and the server cannot check what it does. " +
        `It is marked for MCP (${MARKER}) in XIQ-SE.`,
      ...(missing.length > 0 ? [`Required inputs without a value: ${missing.join(", ")}.`] : []),
    ],
    current: {
      description: workflow.description,
      version: workflow.version,
      // The key must be `value`: that is how the secret filter pairs it with a secret name.
      inputs: inputs.map((i) => ({
        name: i.name,
        type: i.type,
        displayType: i.displayType,
        value: i.value,
      })),
      activities: (workflow.activities ?? []).map((a) => a && `${a.name} (${a.activityType})`),
    },
    mutation: START_MUTATION,
    variables: { input },
    resultPath: ["workflows", "startWorkflow"],
    run: async (nbi) => {
      let now: Workflow;
      try {
        now = await readWorkflow(nbi, workflow.path);
      } catch (err) {
        return {
          status: "ERROR",
          message: `Nothing was started. ${(err as Error).message}`,
          results: null,
        };
      }
      if (now.id !== workflow.id || now.version !== workflow.version) {
        return {
          status: "ERROR",
          message: "The workflow changed since the plan; nothing was started. Plan it again.",
          results: null,
        };
      }
      const data = await nbi.query<Started>(START_MUTATION, { input });
      const started = data.workflows.startWorkflow;
      const id = started?.executionId;
      if (id === null || id === undefined || !["SUCCESS", "PENDING"].includes(started!.status!)) {
        return {
          status: "ERROR",
          message: `XIQ-SE did not start it: ${started?.message ?? "no result"}`,
          results: started,
        };
      }
      return waitForResult(nbi, id);
    },
  };
}
