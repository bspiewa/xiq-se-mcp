import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

interface Manifest {
  server: { mcp_config: { env: Record<string, string> } };
  user_config: Record<string, { default?: string | boolean }>;
}

const manifest = JSON.parse(
  readFileSync(new URL("../mcpb/manifest.json", import.meta.url), "utf8"),
) as Manifest;

/** The environment Claude Desktop would pass: the defaults, overridden by what the user typed. */
function desktopEnv(typed: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(manifest.server.mcp_config.env).map(([name, value]) => {
      const key = /^\$\{user_config\.(\w+)\}$/.exec(value)?.[1] ?? "";
      return [name, typed[key] ?? String(manifest.user_config[key]?.default)];
    }),
  );
}

describe("MCPB manifest", () => {
  it("gives every setting a default, so no ${...} placeholder reaches the server", () => {
    expect(Object.values(desktopEnv({}))).not.toContain("undefined");
  });

  it("leaves the host empty by default, which selects the profiles file", () => {
    expect(desktopEnv({}).XIQSE_HOST).toBe("");
  });

  it("picks OAuth or Basic from the filled-in fields", () => {
    const oauth = desktopEnv({ host: "xiqse.example.com", client_id: "id", client_secret: "s" });
    expect(loadConfig(oauth).auth.kind).toBe("oauth");
    const basic = desktopEnv({ host: "xiqse.example.com", username: "u", password: "p" });
    expect(loadConfig(basic).auth.kind).toBe("basic");
  });
});
