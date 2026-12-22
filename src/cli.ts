/**
 * `xiq-se-mcp profile add | list | test | remove` — manage profiles in a terminal.
 * The secret is prompted for (or read from piped stdin), never taken as an
 * argument: arguments end up in the shell history and the process list.
 */
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { text } from "node:stream/consumers";
import { parseArgs } from "node:util";
import { JsonlAuditLog, type AuditLog } from "./audit.js";
import { ConfigError, expandPath, type Config } from "./config.js";
import { createContext, type InstanceDeps } from "./instances.js";
import { createLogger } from "./logger.js";
import { NbiError } from "./nbi/errors.js";
import {
  loadProfileConfig,
  parseProfile,
  profileConfig,
  readProfiles,
  writeProfiles,
  type Profile,
} from "./profiles.js";
import type { SecretStore } from "./secrets.js";

export const USAGE = `Usage:
  xiq-se-mcp profile add <name> --host <host> --client-id <id> [options]
  xiq-se-mcp profile add <name> --host <host> --username <user> [options]
  xiq-se-mcp profile modify <name> [options]
  xiq-se-mcp profile list
  xiq-se-mcp profile test <name>
  xiq-se-mcp profile remove <name>

Options for add (the client secret / password is prompted for):
  --port <port>        default 8443
  --ca-cert <path>     verify TLS against this CA (PEM)
  --tls-verify         verify TLS against the system CAs
  --output-dir <path>  folder for exports
  --enable-writes      allow changes on this instance
  --replace            overwrite an existing profile
  --no-check           save without checking the login (e.g. VPN is down)

Options for modify (change only what you give; the rest stays as it is):
  --mode <write|read-only>  allow or forbid changes on this instance
  --custom-mutations <on|off>  let the model write its own mutations for you to approve
                       (removals are refused; needs --mode write; off by default)
  --host, --port, --ca-cert, --output-dir   as for add
  --client-id <id> | --username <user>      change the account (switching between the
                       two kinds asks for a new secret)
  --tls-verify | --no-tls-verify            turn certificate verification on or off
  --clear-ca-cert | --clear-output-dir      remove the setting
  --change-secret      prompt for a new client secret / password
  --yes                do not ask to confirm --mode write or --custom-mutations on
  --no-check           save without checking the login
Restart the MCP server after any change.`;

export interface CliDeps {
  path: string;
  secrets: SecretStore;
  /** Overrides for tests. */
  readSecret?: (prompt: string) => Promise<string>;
  print?: (line: string) => void;
  instanceDeps?: InstanceDeps;
  /** Asks a question and returns the typed answer (tests replace it). */
  readLine?: (prompt: string) => Promise<string>;
  /** Where configuration changes are recorded (default: audit-<profile>.jsonl next to the profiles file). */
  audit?: AuditLog;
}

async function promptLine(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) return "";
  const readline = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await readline.question(prompt);
  } finally {
    readline.close();
  }
}

/** Ask without echoing the answer; when stdin is piped, read the secret from it. */
async function promptSecret(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) return (await text(process.stdin)).replace(/\r?\n$/, "");
  process.stderr.write(prompt);
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  const readline = createInterface({ input: process.stdin, output: silent, terminal: true });
  readline.once("SIGINT", () => {
    readline.close();
    process.stderr.write("\n");
    process.exit(130);
  });
  try {
    return await readline.question("");
  } finally {
    readline.close();
    process.stderr.write("\n");
  }
}

function parse(args: string[]) {
  try {
    return parseArgs({
      args,
      allowPositionals: true,
      options: {
        host: { type: "string" },
        port: { type: "string" },
        "client-id": { type: "string" },
        username: { type: "string" },
        "ca-cert": { type: "string" },
        "tls-verify": { type: "boolean" },
        "output-dir": { type: "string" },
        "enable-writes": { type: "boolean" },
        replace: { type: "boolean" },
        "no-check": { type: "boolean" },
        mode: { type: "string" },
        "custom-mutations": { type: "string" },
        "no-tls-verify": { type: "boolean" },
        "clear-ca-cert": { type: "boolean" },
        "clear-output-dir": { type: "boolean" },
        "change-secret": { type: "boolean" },
        yes: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (err) {
    throw new ConfigError(`${(err as Error).message}\n\n${USAGE}`);
  }
}

type Options = ReturnType<typeof parse>["values"];

function profileFromOptions(name: string, options: Options): Profile {
  const { "client-id": clientId, username } = options;
  if (!options.host || (clientId === undefined) === (username === undefined)) {
    throw new ConfigError(`Give --host and either --client-id or --username.\n\n${USAGE}`);
  }
  // `undefined` fields are dropped by JSON.stringify and filled with defaults by zod.
  return parseProfile(name, {
    ...(clientId !== undefined ? { auth: "oauth", clientId } : { auth: "basic", username }),
    host: options.host,
    port: options.port === undefined ? undefined : Number(options.port),
    tlsVerify: options["tls-verify"],
    // Absolute paths: the server may later start in a different folder.
    caCert: options["ca-cert"] && expandPath(options["ca-cert"]),
    outputDir: options["output-dir"] && expandPath(options["output-dir"]),
    enableWrites: options["enable-writes"],
  });
}

/** Apply the options of `profile modify` to a profile; returns the new profile and what changed. */
function modifyProfile(
  name: string,
  old: Profile,
  options: Options,
): { profile: Profile; changes: string[]; connectionChanged: boolean; newKind: boolean } {
  const fail = (message: string) => {
    throw new ConfigError(message);
  };
  const { "client-id": clientId, username, mode } = options;
  if (clientId !== undefined && username !== undefined)
    fail("Give --client-id or --username, not both.");
  if (options["tls-verify"] && options["no-tls-verify"])
    fail("Give --tls-verify or --no-tls-verify, not both.");
  if (options["ca-cert"] !== undefined && options["clear-ca-cert"])
    fail("Give --ca-cert or --clear-ca-cert, not both.");
  if (options["output-dir"] !== undefined && options["clear-output-dir"]) {
    fail("Give --output-dir or --clear-output-dir, not both.");
  }
  if (mode !== undefined && mode !== "write" && mode !== "read-only") {
    fail(`--mode must be "write" or "read-only", not "${mode}".`);
  }

  const custom = options["custom-mutations"];
  if (custom !== undefined && custom !== "on" && custom !== "off") {
    fail(`--custom-mutations must be "on" or "off", not "${custom}".`);
  }

  const next: Record<string, unknown> = { ...old };
  const changes: string[] = [];
  let connectionChanged = false;
  const set = (key: string, value: unknown, connection: boolean) => {
    if (next[key] === value) return;
    next[key] = value;
    changes.push(key);
    if (connection) connectionChanged = true;
  };

  if (options.host !== undefined) set("host", options.host, true);
  if (options.port !== undefined) set("port", Number(options.port), true);
  if (options["tls-verify"]) set("tlsVerify", true, true);
  if (options["no-tls-verify"]) set("tlsVerify", false, true);
  if (options["ca-cert"] !== undefined) set("caCert", expandPath(options["ca-cert"]), true);
  if (options["clear-ca-cert"]) set("caCert", undefined, true);
  if (options["output-dir"] !== undefined)
    set("outputDir", expandPath(options["output-dir"]), false);
  if (options["clear-output-dir"]) set("outputDir", undefined, false);
  if (mode !== undefined) set("enableWrites", mode === "write", false);
  if (custom !== undefined) set("customMutations", custom === "on", false);
  // Without writes the switch means nothing; keep the file from saying otherwise.
  if (next.enableWrites === false) set("customMutations", false, false);
  if (custom === "on" && next.enableWrites !== true) {
    fail("--custom-mutations on needs write mode: add --mode write.");
  }

  // The account: the same kind keeps the stored secret; another kind needs a new one.
  const account = clientId ?? username;
  let auth = old.auth;
  let newKind = false;
  if (account !== undefined) {
    auth = clientId !== undefined ? "oauth" : "basic";
    const oldAccount = old.auth === "oauth" ? old.clientId : old.username;
    newKind = auth !== old.auth;
    if (newKind || oldAccount !== account) {
      changes.push(newKind ? "auth" : auth === "oauth" ? "clientId" : "username");
      connectionChanged = true;
    }
    delete next.clientId;
    delete next.username;
    next[auth === "oauth" ? "clientId" : "username"] = account;
  }
  if (options["change-secret"]) {
    connectionChanged = true;
    changes.push("secret");
  }

  if (changes.length === 0) fail(`Nothing to change: give at least one option.\n\n${USAGE}`);
  return { profile: parseProfile(name, { ...next, auth }), changes, connectionChanged, newKind };
}

export async function runProfileCommand(args: string[], deps: CliDeps): Promise<void> {
  const { path, secrets } = deps;
  const print = deps.print ?? ((line: string) => void process.stdout.write(line + "\n"));
  const { values: options, positionals } = parse(args);
  const [action, name, ...extra] = positionals;
  if (options.help || action === "help") {
    print(USAGE);
    return;
  }
  if (extra.length > 0) throw new ConfigError(`Unexpected argument "${extra[0]}"\n\n${USAGE}`);
  const profiles = readProfiles(path);

  const checkLogin = async (config: Config): Promise<void> => {
    const { client, auth } = createContext(
      config,
      deps.instanceDeps ?? { logger: createLogger("error") },
    );
    try {
      const { latencyMs } = await client.ping();
      const roles = auth.info().roles;
      print(`Login to ${config.baseUrl} works (${latencyMs} ms).`);
      if (roles) print(`Roles: ${roles.join(", ")}`);
      if (!config.tls.verify) print("Note: the TLS certificate is not verified.");
    } catch (err) {
      throw new ConfigError(err instanceof NbiError ? err.toUserMessage() : String(err));
    }
  };

  const existing = (): [string, Profile] => {
    const profile = name === undefined ? undefined : profiles.get(name);
    if (name === undefined || !profile) {
      throw new ConfigError(
        name === undefined ? `Give a profile name.\n\n${USAGE}` : `No profile "${name}" in ${path}`,
      );
    }
    return [name, profile];
  };

  switch (action) {
    case "add": {
      if (name === undefined) throw new ConfigError(`Give a profile name.\n\n${USAGE}`);
      if (profiles.has(name) && !options.replace) {
        throw new ConfigError(`Profile "${name}" already exists; use --replace to overwrite it`);
      }
      const profile = profileFromOptions(name, options);
      const label = profile.auth === "oauth" ? "Client secret" : "Password";
      const secret = await (deps.readSecret ?? promptSecret)(`${label} for "${name}": `);
      if (!secret) throw new ConfigError(`${label} is empty; nothing was saved`);
      const config = profileConfig(name, profile, secret);
      if (!options["no-check"]) {
        try {
          await checkLogin(config);
        } catch (err) {
          throw new ConfigError(
            `${(err as Error).message}\nNothing was saved. Use --no-check to save anyway.`,
          );
        }
      }
      await secrets.set(name, secret);
      writeProfiles(path, profiles.set(name, profile));
      print(`Saved profile "${name}". Restart the MCP server to use it.`);
      return;
    }
    case "modify": {
      const [key, old] = existing();
      const { profile, changes, connectionChanged, newKind } = modifyProfile(key, old, options);
      const enablingWrites = profile.enableWrites && !old.enableWrites;
      const enablingCustom = profile.customMutations && !old.customMutations;
      if ((enablingWrites || enablingCustom) && !options.yes) {
        const what = enablingCustom
          ? "lets the model write its own mutations (you approve each; removals are refused)"
          : "allows changes";
        const typed = await (deps.readLine ?? promptLine)(
          `This ${what} on "${key}" (${profile.host}). Type the profile name to confirm: `,
        );
        if (typed.trim() !== key) {
          throw new ConfigError(
            "Not confirmed; nothing was changed. Use --yes to skip this question.",
          );
        }
      }

      let newSecret: string | undefined;
      if (newKind || options["change-secret"]) {
        const label = profile.auth === "oauth" ? "Client secret" : "Password";
        newSecret = await (deps.readSecret ?? promptSecret)(`${label} for "${key}": `);
        if (!newSecret) throw new ConfigError(`${label} is empty; nothing was changed`);
      }
      if (connectionChanged && !options["no-check"]) {
        try {
          const config =
            newSecret !== undefined
              ? profileConfig(key, profile, newSecret)
              : await loadProfileConfig(key, profile, secrets);
          await checkLogin(config);
        } catch (err) {
          throw new ConfigError(
            `${(err as Error).message}\nNothing was changed. Use --no-check to save anyway.`,
          );
        }
      }
      if (newSecret !== undefined) await secrets.set(key, newSecret);
      writeProfiles(path, profiles.set(key, profile));

      if (
        profile.enableWrites !== old.enableWrites ||
        profile.customMutations !== old.customMutations
      ) {
        const audit =
          deps.audit ??
          new JsonlAuditLog(join(dirname(path), `audit-${key}.jsonl`), createLogger("error"));
        await audit.record({
          ts: new Date().toISOString(),
          instance: key,
          kind: "config",
          operationName: "profile modify",
          query: [
            profile.enableWrites !== old.enableWrites &&
              `mode: ${old.enableWrites ? "write" : "read-only"} -> ${profile.enableWrites ? "write" : "read-only"}`,
            profile.customMutations !== old.customMutations &&
              `custom mutations: ${old.customMutations ? "on" : "off"} -> ${profile.customMutations ? "on" : "off"}`,
          ]
            .filter(Boolean)
            .join("; "),
          status: "ok",
          durationMs: 0,
        });
      }
      print(`Changed profile "${key}": ${changes.join(", ")}. Restart the MCP server to apply it.`);
      if (profile.enableWrites) print(`Writes are ENABLED for "${key}".`);
      if (profile.customMutations) print(`Custom mutations are ON for "${key}".`);
      return;
    }
    case "list":
      if (profiles.size === 0) print(`No profiles in ${path}`);
      for (const [key, p] of profiles) {
        const account = p.auth === "oauth" ? `client ${p.clientId}` : `user ${p.username}`;
        print(
          `${key}\t${p.host}:${p.port}\t${account}\t${p.enableWrites ? "writes ENABLED" : "read-only"}${p.customMutations ? ", custom mutations ON" : ""}`,
        );
      }
      return;
    case "test": {
      const [key, profile] = existing();
      await checkLogin(await loadProfileConfig(key, profile, secrets));
      return;
    }
    case "remove": {
      const [key] = existing();
      await secrets.delete(key);
      profiles.delete(key);
      writeProfiles(path, profiles);
      print(`Removed profile "${key}" and its stored secret.`);
      return;
    }
    default:
      throw new ConfigError(USAGE);
  }
}
