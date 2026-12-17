#!/usr/bin/env node
/**
 * Entry point: serve MCP over stdio, or manage profiles (`xiq-se-mcp profile …`).
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { runProfileCommand } from "./cli.js";
import { ConfigError, loadConfig, loadLogLevel } from "./config.js";
import { Instances, type InstanceSource } from "./instances.js";
import { createLogger } from "./logger.js";
import { loadProfileConfig, profilesPath, readProfiles } from "./profiles.js";
import { KeychainSecretStore } from "./secrets.js";
import { createServer } from "./server.js";
import { VERSION } from "./version.js";

/** XIQSE_HOST set: one instance from the environment. Otherwise: the profiles file. */
function loadSources(): Map<string, InstanceSource> {
  if (process.env.XIQSE_HOST) {
    const config = loadConfig();
    const { host, port, auth, enableWrites, label } = config;
    const source = { host, port, auth: auth.kind, enableWrites, loadConfig: async () => config };
    return new Map([[label, source]]);
  }
  const path = profilesPath();
  const secrets = new KeychainSecretStore();
  const sources = new Map<string, InstanceSource>();
  for (const [name, profile] of readProfiles(path)) {
    const { host, port, auth, enableWrites } = profile;
    sources.set(name, {
      host,
      port,
      auth,
      enableWrites,
      loadConfig: () => loadProfileConfig(name, profile, secrets),
    });
  }
  if (sources.size === 0) {
    throw new ConfigError(`No profiles in ${path}. Add one with: xiq-se-mcp profile add <name>`);
  }
  return sources;
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (command === "profile") {
    await runProfileCommand(args, { path: profilesPath(), secrets: new KeychainSecretStore() });
    return;
  }
  if (command !== undefined) {
    throw new ConfigError(`Unknown command "${command}". Available: profile`);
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
