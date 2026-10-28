import type { Config } from "../config.js";
import type { Logger } from "../logger.js";
import type { AuthProvider } from "../nbi/auth.js";
import type { NbiClient } from "../nbi/client.js";

/** Everything a tool handler may need, passed to each `register…Tools` function. */
export interface ToolContext {
  config: Config;
  client: NbiClient;
  auth: AuthProvider;
  logger: Logger;
}
