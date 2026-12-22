#!/usr/bin/env node
/**
 * Entry point: serve MCP over stdio, or manage profiles (`xiq-se-mcp profile …`).
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { runProfileCommand, USAGE as PROFILE_USAGE } from "./cli.js";
import { ConfigError, loadConfig, loadLogLevel } from "./config.js";
import { Instances, type InstanceSource } from "./instances.js";
import { createLogger } from "./logger.js";
import { loadProfileConfig, profilesPath, readProfiles } from "./profiles.js";
import { KeychainSecretStore } from "./secrets.js";
import { createServer } from "./server.js";
import { VERSION } from "./version.js";

/** XIQSE_HOST set and not empty: one instance from the environment. Otherwise: the profiles file. */
function loadSources(): Map<string, InstanceSource> {
  if (process.env.XIQSE_HOST) {
    const config = loadConfig();
    const { host, port, auth, enableWrites, customMutations, label } = config;
    const source = {
      host,
      port,
      auth: auth.kind,
      enableWrites,
      customMutations,
      loadConfig: async () => config,
    };
    return new Map([[label, source]]);
  }
  const path = profilesPath();
  const secrets = new KeychainSecretStore();
  const sources = new Map<string, InstanceSource>();
  for (const [name, profile] of readProfiles(path)) {
    const { host, port, auth, enableWrites, customMutations } = profile;
    sources.set(name, {
      host,
      port,
      auth,
      enableWrites,
      customMutations,
      loadConfig: () => loadProfileConfig(name, profile, secrets),
      stillWritable: () => {
        const now = readProfiles(path).get(name);
        return now?.enableWrites === true && now.host === host && now.port === port;
      },
      stillCustomMutations: () => readProfiles(path).get(name)?.customMutations === true,
    });
  }
  if (sources.size === 0) {
    throw new ConfigError(
      `No profiles in ${path}. Add one with: xiq-se-mcp profile add <name>, ` +
        "or fill in the XIQ-SE host in the Claude Desktop extension settings.",
    );
  }
  return sources;
}

const HELP = `xiq-se-mcp ${VERSION} - unofficial MCP server for ExtremeCloud IQ - Site Engine (XIQ-SE)

Usage:
  xiq-se-mcp                 start the MCP server on stdio (this is what an MCP client runs)
  xiq-se-mcp profile ...     manage profiles (one profile = one XIQ-SE instance)
  xiq-se-mcp --help | -h     show this help
  xiq-se-mcp --version | -v  show the version

Profile commands (also: xiq-se-mcp profile --help):

${PROFILE_USAGE.replace(/^Usage:\n/, "")}

Environment: XIQSE_LOG_LEVEL (debug|info|warn|error), XIQSE_TIMEOUT_MS, XIQSE_PROFILES_FILE.
Docs: README.md and docs/DESIGN.md in the repository.`;

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (command === "--help" || command === "-h" || command === "help") {
    process.stdout.write(HELP + "\n");
    return;
  }
  if (command === "--version" || command === "-v") {
    process.stdout.write(VERSION + "\n");
    return;
  }
  if (command === "profile") {
    await runProfileCommand(args, { path: profilesPath(), secrets: new KeychainSecretStore() });
    return;
  }
  if (command !== undefined) {
    throw new ConfigError(`Unknown command "${command}". Available: profile. Try --help.`);
  }

  const logger = createLogger(loadLogLevel());
  const instances = new Instances(loadSources(), { logger });
  logger.info(`xiq-se-mcp ${VERSION} starting, profiles: ${instances.names().join(", ")}`);
  await createServer(instances).connect(new StdioServerTransport());
}

main().catch((err: unknown) => {
  if (err instanceof ConfigError) console.error(`[xiq-se-mcp] ${err.message}`);
  else console.error("[xiq-se-mcp] Fatal:", err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
