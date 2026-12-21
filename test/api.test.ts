import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkQuery } from "../src/schema/guard.js";
import { limitSize } from "../src/schema/limit.js";
import { parseSchema } from "../src/schema/load.js";
import { listOperations, queryTemplate } from "../src/schema/operations.js";
import { redactResult } from "../src/schema/secrets.js";
import { buildIndex } from "../src/schema/store.js";
import { dropUnsetVariables } from "../src/schema/variables.js";
import { createBm25Engine } from "../src/search/bm25.js";

/** Hand-written, with the same quirks as the XIQ-SE file. */
const SDL = `
type Query {
  network: Network
  policy: Policy
}
type Mutation {
  network: NetworkMutations
}
type Network {
  devices: [Device]
  #Look up one device
  device(ip: String): Device
}
type Policy {
  openDomain(name: String!): String
  domainNames: [String]
}
type NetworkMutations {
  deleteDevices(ips: [String]): String
}
type Device {
  ip: String
  sysName: String
  up: Boolean
  uptime: Long
  credential: Credential
  vars: [CustomVariable]
  outputs: [VariableDefinition]
  setGroups(groups: [String]): String
}
type VariableDefinition {
  name: String
  type: String
  value: String
  defaultValue: String
}
type Credential {
  credentialName: String
  communityName: String
  authPassword: String
}
type CustomVariable {
  name: String
  value: String
}
type Empty {
}
`;

const schema = parseSchema(SDL);

describe("checkQuery", () => {
  it.each([
    "{ network { devices { ip sysName credential { credentialName } } } }",
    "query ($ip: String) { network { device(ip: $ip) { uptime vars { name value } } } }",
    "{ policy { domainNames } }",
  ])("accepts %s", (query) => {
    expect(() => checkQuery(schema, query)).not.toThrow();
  });

  it.each([
    ['mutation { network { deleteDevices(ips: ["a"]) } }', /read-only/],
    ["fragment F on Device { ip } mutation { network { deleteDevices } }", /read-only/],
    ["{ network { devices { ip } } } { policy { domainNames } }", /one operation|anonymous/],
    ['{ policy { openDomain(name: "x") } }', /allowlist/],
    ['{ p: policy { ...F } } fragment F on Policy { x: openDomain(name: "x") }', /allowlist/],
    ["{ network { devices { credential { x: communityName } } } }", /secret field/],
    [
      "{ network { devices { credential { ...F } } } } fragment F on Credential { authPassword }",
      /secret field/,
    ],
    ["{ network { devices { vars { value } } } }", /next to "value"/],
    ["{ network { devices { vars { n: name value } } } }", /aliases/],
    ['{ network { devices { setGroups(groups: ["a"]) } } }', /change server state/],
    ["{ network { devices { outputs { defaultValue } } } }", /next to "value"/],
    ["{ network { nothing } }", /Invalid query/],
    ["{ __schema { types { name } } }", /refused/],
  ])("refuses %s", (query, message) => {
    expect(() => checkQuery(schema, query)).toThrow(message);
  });
});

describe("dropUnsetVariables", () => {
  const query = "query ($ip: String) { network { device(ip: $ip) { ip } } }";

  it("removes optional variables that have no value", () => {
    const cleaned = dropUnsetVariables(query, {});
    expect(cleaned).not.toContain("$ip");
    expect(() => checkQuery(schema, cleaned)).not.toThrow();
  });

  it("keeps the query as written when the value is given", () => {
    expect(dropUnsetVariables(query, { ip: "10.0.0.1" })).toBe(query);
  });
});

describe("redactResult", () => {
  it("removes secrets from free-form values", () => {
    const redacted = JSON.stringify(
      redactResult({
        json: { sharedSecret: "s1", nested: { snmpPassword: { value: "s2" } } },
        pairs: ["ip=10.0.0.1,sharedSecret=s3,name=x", "communityName: s4"],
        xml: "<a><password>s5</password></a>",
        vars: [{ name: "enablePassword", value: "s6" }],
      }),
    );
    expect(redacted).not.toMatch(/s[1-6]/);
    expect(redacted).toContain("ip=10.0.0.1");
    expect(redacted).toContain("name=x");
  });

  it("covers other spellings, escaped JSON, numbers, PEM keys and typed variables", () => {
    const redacted = JSON.stringify(
      redactResult({
        privateKey: "s1",
        accessToken: "s2",
        pwd: "s3",
        password: 90001,
        json: JSON.stringify({ inner: JSON.stringify({ sharedSecret: "two words s4" }) }),
        pem: "-----BEGIN RSA PRIVATE KEY-----\ns5\n-----END RSA PRIVATE KEY-----",
        outputs: [{ name: "login", type: "password", value: "s6", defaultValue: "s7" }],
      }),
    );
    expect(redacted).not.toMatch(/s[1-7]|90001/);
  });

  it("keeps ordinary values and credential objects", () => {
    const data = { credential: { credentialName: "lab" }, overrideSharedSecret: true };
    expect(redactResult(data)).toEqual(data);
  });
});

describe("limitSize", () => {
  it("cuts the longest list and says so", () => {
    const data = { network: { devices: Array.from({ length: 100 }, (_, i) => ({ i })) } };
    const { data: cut, notes } = limitSize(data, 300);
    expect(JSON.stringify(cut).length).toBeLessThanOrEqual(300);
    expect(notes[0]).toMatch(/data\.network\.devices: showing 25 of 100/);
  });
});

describe("operations", () => {
  it("lists both kinds with comments and runnable templates", () => {
    const operations = listOperations(schema);
    expect(operations.find((o) => o.name === "network.device")?.description).toBe(
      "Look up one device",
    );
    for (const op of operations.filter((o) => o.runnable)) {
      expect(() => checkQuery(schema, queryTemplate(op))).not.toThrow();
    }
  });
});

// The real schema is Extreme's and not in git, so these run only where someone downloaded it.
let real: string | undefined;
try {
  real = readFileSync("schema.idl", "utf8");
} catch {
  real = undefined;
}

describe.skipIf(!real)("with a downloaded schema.idl", () => {
  it("has a valid template for every runnable query", () => {
    const { schema: full, operations } = buildIndex(real!, createBm25Engine);
    const runnable = [...operations.values()].filter((o) => o.runnable);
    expect(runnable.length).toBeGreaterThan(100);
    for (const op of runnable) {
      expect(() => checkQuery(full, queryTemplate(op)), op.name).not.toThrow();
    }
  });

  it("finds the expected operation for most evaluation questions", async () => {
    const index = buildIndex(real!, createBm25Engine);
    const cases = JSON.parse(readFileSync("docs/search-eval.json", "utf8")) as {
      en: string;
      expected: string[];
    }[];
    const misses: string[] = [];
    for (const { en, expected } of cases) {
      const found = [
        ...(await index.queries.search(en, 5)),
        ...(await index.mutations.search(en, 5)),
      ];
      if (!expected.some((name) => found.includes(name))) misses.push(en);
    }
    console.error(`search eval: ${cases.length - misses.length}/${cases.length}`, misses);
    expect(misses.length).toBeLessThanOrEqual(10);
  });
});
