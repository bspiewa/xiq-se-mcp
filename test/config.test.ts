import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";

const oauthEnv = {
  XIQSE_HOST: "xiqse.example.local",
  XIQSE_CLIENT_ID: "id",
  XIQSE_CLIENT_SECRET: "secret",
};

describe("loadConfig", () => {
  it("applies defaults for an OAuth setup", () => {
    const config = loadConfig(oauthEnv);
    expect(config.baseUrl).toBe("https://xiqse.example.local:8443");
    expect(config.label).toBe("xiqse.example.local");
    expect(config.auth).toEqual({ kind: "oauth", clientId: "id", clientSecret: "secret" });
    expect(config.tls).toEqual({ verify: false });
    expect(config.enableWrites).toBe(false);
    expect(config.logLevel).toBe("info");
    expect(config.auditLogPath).toMatch(/\.xiq-se-mcp[/\\]audit-xiqse\.example\.local\.jsonl$/);
  });

  it("supports basic auth, custom port, label and flags", () => {
    const config = loadConfig({
      XIQSE_HOST: "10.0.0.5",
      XIQSE_PORT: "9443",
      XIQSE_LABEL: "Customer A",
      XIQSE_AUTH: "basic",
      XIQSE_USERNAME: "admin",
      XIQSE_PASSWORD: "pw",
      XIQSE_ENABLE_WRITES: "TRUE",
      XIQSE_READONLY_WORKFLOWS: " MCP/A , ,MCP/B ",
    });
    expect(config.baseUrl).toBe("https://10.0.0.5:9443");
    expect(config.auth.kind).toBe("basic");
    expect(config.enableWrites).toBe(true);
    expect(config.readOnlyWorkflows).toEqual(["MCP/A", "MCP/B"]);
    expect(config.auditLogPath).toMatch(/audit-Customer_A\.jsonl$/);
  });

  it("wraps IPv6 literals in brackets", () => {
    expect(loadConfig({ ...oauthEnv, XIQSE_HOST: "fd00::5" }).baseUrl).toBe(
      "https://[fd00::5]:8443",
    );
  });

  it("treats empty strings as unset", () => {
    const config = loadConfig({ ...oauthEnv, XIQSE_PORT: "", XIQSE_LABEL: "", XIQSE_AUTH: "" });
    expect(config.port).toBe(8443);
    expect(config.auth.kind).toBe("oauth");
  });

  it("loads a CA certificate and turns verification on", () => {
    const dir = mkdtempSync(join(tmpdir(), "xiqse-"));
    const caPath = join(dir, "ca.pem");
    writeFileSync(caPath, "-----BEGIN CERTIFICATE-----\n...");
    const config = loadConfig({ ...oauthEnv, XIQSE_CA_CERT: caPath });
    expect(config.tls.verify).toBe(true);
    expect(config.tls.ca).toContain("BEGIN CERTIFICATE");
  });

  it.each([
    [{}, /XIQSE_HOST is required/],
    [{ ...oauthEnv, XIQSE_HOST: "https://x" }, /without scheme/],
    [{ ...oauthEnv, XIQSE_CLIENT_SECRET: undefined }, /XIQSE_CLIENT_SECRET/],
    [{ ...oauthEnv, XIQSE_AUTH: "basic" }, /XIQSE_USERNAME/],
    [{ ...oauthEnv, XIQSE_AUTH: "ldap" }, /XIQSE_AUTH/],
    [{ ...oauthEnv, XIQSE_PORT: "abc" }, /XIQSE_PORT/],
    [{ ...oauthEnv, XIQSE_ENABLE_WRITES: "maybe" }, /XIQSE_ENABLE_WRITES/],
    [{ ...oauthEnv, XIQSE_CA_CERT: "/nonexistent/ca.pem" }, /Cannot read XIQSE_CA_CERT/],
  ])("rejects invalid config %#", (env, message) => {
    expect(() => loadConfig(env)).toThrow(ConfigError);
    expect(() => loadConfig(env)).toThrow(message);
  });
});
