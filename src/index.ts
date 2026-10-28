#!/usr/bin/env node
/**
 * Entry point: read config, build the server, serve MCP over stdio.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ConfigError, loadConfig } from "./config.js";
import { createLogger } from "./logger.js";
import { createServer } from "./server.js";
import { VERSION } from "./version.js";

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`[xiq-se-mcp] ${err.message}`);
      process.exit(1);
    }
    throw err;
  }

  const logger = createLogger(config.logLevel);
  logger.info(`xiq-se-mcp ${VERSION} starting for "${config.label}" (${config.baseUrl})`);
  if (!config.tls.verify) {
    logger.warn(
      "TLS certificate verification is DISABLED. Set XIQSE_CA_CERT (or XIQSE_TLS_VERIFY=true) to verify the XIQ-SE certificate.",
    );
  }
  if (config.enableWrites) {
    logger.warn("Write tools are ENABLED (XIQSE_ENABLE_WRITES=true).");
  }
  logger.info(`Audit log: ${config.auditLogPath}`);

  const { server } = createServer({ config, logger });
  await server.connect(new StdioServerTransport());
}

main().catch((err: unknown) => {
  console.error("[xiq-se-mcp] Fatal:", err instanceof Error ? err.message : err);
  process.exit(1);
});
