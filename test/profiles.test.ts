import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runProfileCommand } from "../src/cli.js";
import { ConfigError } from "../src/config.js";
import { loadProfileConfig, parseProfile, readProfiles } from "../src/profiles.js";
import { BASE_URL, MemoryAuditLog, MemorySecretStore, mockHttp, silentLogger } from "./helpers.js";

const ADD = ["add", "lab", "--host", "xiqse.test", "--username", "root"];

function setup(secret = "s3cret-value") {
  const path = join(mkdtempSync(join(tmpdir(), "xiqse-")), "sub", "profiles.json");
  const secrets = new MemorySecretStore();
  const { agent, http } = mockHttp();
  const output: string[] = [];
  const run = (...args: string[]) =>
    runProfileCommand(args, {
      path,
      secrets,
      readSecret: async () => secret,
      print: (line) => output.push(line),
      instanceDeps: { logger: silentLogger, http, audit: new MemoryAuditLog() },
    });
  const answer = (status: number) =>
    agent
      .get(BASE_URL)
      .intercept({ path: "/nbi/graphql", method: "POST" })
      .reply(status, { data: { __typename: "Query" } });
  return { path, secrets, output, run, answer };
}

describe("profile commands", () => {
  it("add checks the login, then saves the secret only in the secret store", async () => {
    const { path, secrets, output, run, answer } = setup();
    answer(200);
    await run(...ADD);
    expect(secrets.values.get("lab")).toBe("s3cret-value");
    expect(readFileSync(path, "utf8") + output.join()).not.toContain("s3cret-value");
    expect(readProfiles(path).get("lab")).toMatchObject({
      auth: "basic",
      username: "root",
      port: 8443,
      enableWrites: false,
    });
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("add saves nothing when the login fails", async () => {
    const { path, secrets, run, answer } = setup();
    answer(401);
    answer(401); // the client retries once after a 401
    await expect(run(...ADD)).rejects.toThrow(/rejected the credentials[^]*Nothing was saved/);
    expect(secrets.values.size).toBe(0);
    expect(readProfiles(path).size).toBe(0);
  });

  it("add --no-check works offline and needs --replace to overwrite", async () => {
    const { path, run } = setup();
    await run(...ADD, "--no-check");
    await expect(run(...ADD, "--no-check")).rejects.toThrow(/already exists/);
    await run(...ADD, "--no-check", "--replace", "--port", "9443");
    expect(readProfiles(path).get("lab")?.port).toBe(9443);
  });

  it("test and remove work on a stored profile", async () => {
    const { path, secrets, output, run, answer } = setup();
    await run(...ADD, "--no-check");
    answer(200);
    await run("test", "lab");
    expect(output.join("\n")).toMatch(/Login to https:\/\/xiqse\.test:8443 works/);
    await run("remove", "lab");
    expect(secrets.values.size).toBe(0);
    expect(readProfiles(path).size).toBe(0);
  });

  it.each([
    [["add", "Lab", "--host", "x", "--username", "u"], /lowercase/],
    [["add", "lab", "--host", "x"], /either --client-id or --username/],
    [["add", "lab", "--host", "x", "--username", "u", "--client-id", "c"], /either/],
    [["add", "lab", "--host", "x", "--username", "u", "--port", "abc"], /port/],
    [["add", "lab", "--password", "p"], /Unknown option/],
    [["test", "nope"], /No profile "nope"/],
    [[], /Usage/],
  ])("rejects bad arguments %#", async (args, message) => {
    const { run } = setup();
    await expect(run(...args)).rejects.toThrow(message);
  });
});

describe("profiles file", () => {
  it("rejects a secret written into the file", () => {
    const { path: nested } = setup();
    const path = nested.replace(/sub.profiles\.json$/, "profiles.json");
    const lab = { auth: "basic", host: "x", username: "u", password: "p" };
    writeFileSync(path, JSON.stringify({ profiles: { lab } }));
    expect(() => readProfiles(path)).toThrow(ConfigError);
    expect(() => readProfiles(path)).toThrow(/password/);
  });

  it("builds a config named after the profile and reports a missing secret", async () => {
    const profile = parseProfile("lab", { auth: "oauth", clientId: "id", host: "x" });
    const secrets = new MemorySecretStore();
    await expect(loadProfileConfig("lab", profile, secrets)).rejects.toThrow(/No secret stored/);
    await secrets.set("lab", " spaced secret ");
    const config = await loadProfileConfig("lab", profile, secrets);
    expect(config.label).toBe("lab");
    expect(config.auditLogPath).toMatch(/audit-lab\.jsonl$/);
    expect(config.auth).toEqual({
      kind: "oauth",
      clientId: "id",
      clientSecret: " spaced secret ",
    });
  });
});
