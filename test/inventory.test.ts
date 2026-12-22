import { describe, expect, it } from "vitest";
import { auditDevices } from "../src/inventory/audit.js";
import * as data from "../src/inventory/data.js";
import { selectDevices } from "../src/inventory/filter.js";
import { checkQuery } from "../src/schema/guard.js";
import { parseSchema } from "../src/schema/load.js";
import { readFileSync } from "node:fs";
import { DEVICES, SITES } from "./mock/fixtures.js";

const schema = parseSchema(readFileSync(new URL("./mock/schema.graphql", import.meta.url), "utf8"));
const sites = new Map<string, data.Site>(SITES.map((s) => [s.location, s]));
const audit = (expected: Parameters<typeof auditDevices>[0]["expected"] = [], selected = DEVICES) =>
  auditDevices({
    all: DEVICES,
    selected,
    sites,
    nacSwitches: new Map([["192.0.2.1", "Other"]]),
    expected,
  });
const findings = (result: ReturnType<typeof audit>, ip: string) =>
  result.devices.find((d) => d.ip === ip)?.findings.map((f) => f.check);

describe("inventory queries", () => {
  const queries = Object.entries(data).filter(([name]) => name.endsWith("_QUERY"));
  // The same guard as run_query: allowlisted operations and no secret fields.
  it.each(queries)("%s passes the run_query guard", (_name, query) => {
    expect(() => checkQuery(schema, query as string)).not.toThrow();
  });
});

describe("selectDevices", () => {
  const names = (filter: Parameters<typeof selectDevices>[1]) =>
    selectDevices(DEVICES, filter).map((d) => d.sysName);

  it("filters by site with subsites, by full path or name", () => {
    expect(names({ site: "/World/Test/Fabric" })).toEqual(["fabric-1", "fabric-2"]);
    expect(names({ site: "fabric" })).toEqual(["fabric-1", "fabric-2"]);
    expect(names({ site: "/World/Test" })).toHaveLength(DEVICES.length);
    expect(names({ site: "/World/Tes" })).toEqual([]);
  });

  it("combines location, device type, contact and IP filters", () => {
    expect(names({ location: "hq", deviceType: "fabric engine", contact: "NOC" })).toHaveLength(2);
    expect(names({ deviceType: "summit" })).toEqual(["exos-1"]);
    expect(names({ ips: ["192.0.2.1"], location: "elsewhere" })).toEqual([]);
  });
});

describe("auditDevices", () => {
  it("compares devices with their site and with each other", () => {
    const result = audit();
    expect(findings(result, "192.0.2.1")).toEqual(["enforce needed", "NAC engine group vs site"]);
    expect(findings(result, "192.0.2.2")).toEqual(["NAC switch vs site"]);
    // Two AP firmware versions, one each: both are reported.
    expect(findings(result, "192.0.2.4")).toEqual(["firmware differs within type"]);
    expect(findings(result, "192.0.2.5")).toContain("status");
  });

  it("checks expected rows, also for devices outside the filter", () => {
    const result = audit(
      [
        { serial: "MOCK-00003", site: "/World/Test/Fabric", nacSwitch: true },
        { ip: "203.0.113.9" },
      ],
      [],
    );
    expect(result.devices.map((d) => d.ip)).toEqual(["192.0.2.3"]);
    expect(findings(result, "192.0.2.3")).toEqual(["expected site", "expected NAC switch"]);
    expect(result.unmatched).toEqual([{ ip: "203.0.113.9" }]);
  });
});
