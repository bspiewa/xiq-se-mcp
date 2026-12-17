/**
 * `xiq-se-mcp profile add | list | test | remove` — manage profiles in a terminal.
 * The secret is prompted for (or read from piped stdin), never taken as an
 * argument: arguments end up in the shell history and the process list.
 */
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { text } from "node:stream/consumers";
import { parseArgs } from "node:util";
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

const USAGE = `Usage:
  xiq-se-mcp profile add <name> --host <host> --client-id <id> [options]
  xiq-se-mcp profile add <name> --host <host> --username <user> [options]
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
  --no-check           save without checking the login (e.g. VPN is down)`;

export interface CliDeps {
  path: string;
  secrets: SecretStore;
  /** Overrides for tests. */
  readSecret?: (prompt: string) => Promise<string>;
  print?: (line: string) => void;
  instanceDeps?: InstanceDeps;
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

export async function runProfileCommand(args: string[], deps: CliDeps): Promise<void> {
  const { path, secrets } = deps;
  const print = deps.print ?? ((line: string) => void process.stdout.write(line + "\n"));
  const { values: options, positionals } = parse(args);
  const [action, name, ...extra] = positionals;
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
    case "list":
      if (profiles.size === 0) print(`No profiles in ${path}`);
      for (const [key, p] of profiles) {
        const account = p.auth === "oauth" ? `client ${p.clientId}` : `user ${p.username}`;
        print(
          `${key}\t${p.host}:${p.port}\t${account}\t${p.enableWrites ? "writes ENABLED" : "read-only"}`,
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
