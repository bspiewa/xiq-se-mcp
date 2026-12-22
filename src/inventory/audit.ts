/**
 * Checks of the inventory data of devices: against their site's settings, against each
 * other, and against values the user expects (e.g. from a CSV list).
 */
import { z } from "zod";
import type { Device, Site } from "./data.js";

const text = z.string().trim().min(1).max(255);

export const expectedSchema = z.strictObject({
  ip: text.optional().describe("Identifies the device (ip or serial is required)"),
  serial: text.optional().describe("Identifies the device (ip or serial is required)"),
  site: text.optional().describe("Full site path"),
  sysName: text.optional(),
  nickName: text.optional(),
  location: text.optional().describe("sysLocation"),
  contact: text.optional().describe("sysContact"),
  policyDomain: text.optional(),
  engineGroup: text.optional().describe("NAC engine group of the switch"),
  nacSwitch: z.boolean().optional().describe("Should the device be a NAC switch"),
  firmware: text.optional(),
});

export type Expected = z.infer<typeof expectedSchema>;

export interface Finding {
  check: string;
  actual: string;
  expected?: string;
}

export interface AuditedDevice {
  ip: string;
  name: string;
  serial: string;
  site: string;
  type: string;
  findings: Finding[];
}

export interface AuditInput {
  /** Every device of the instance: duplicates and firmware are judged against all of them. */
  all: Device[];
  selected: Device[];
  sites: Map<string, Site>;
  /** `undefined` if NAC data could not be read (missing permission). */
  nacSwitches: Map<string, string | null> | undefined;
  expected: Expected[];
}

const serialOf = (d: Device) => d.deviceData?.serialNumber ?? "";
const typeOf = (d: Device) =>
  [d.deviceDisplayFamily, d.deviceData?.subFamily].filter(Boolean).join(" / ");

/** Values that more than one device has. */
function duplicates(devices: Device[], key: (d: Device) => string): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const d of devices) {
    const value = key(d);
    if (value) groups.set(value, [...(groups.get(value) ?? []), d.ip]);
  }
  return new Map([...groups].filter(([, ips]) => ips.length > 1));
}

/** Third-party devices share one family, so the chassis type (sysObjectID) separates models. */
const firmwareGroup = (d: Device) => `${typeOf(d)} ${d.chassisType ?? ""}`;

/** For each device type, how many devices run each firmware version. */
function firmwareByType(devices: Device[]): Map<string, Map<string, number>> {
  const types = new Map<string, Map<string, number>>();
  for (const d of devices) {
    if (!d.firmware) continue;
    const versions = types.get(firmwareGroup(d)) ?? new Map<string, number>();
    versions.set(d.firmware, (versions.get(d.firmware) ?? 0) + 1);
    types.set(firmwareGroup(d), versions);
  }
  return types;
}

export function auditDevices(input: AuditInput): {
  devices: AuditedDevice[];
  unmatched: Expected[];
} {
  const { all, sites, nacSwitches } = input;
  const unmatched: Expected[] = [];
  const rows = new Map<Device, Expected[]>();
  for (const row of input.expected) {
    const device = all.find(
      (d) => (!row.ip || d.ip === row.ip) && (!row.serial || serialOf(d) === row.serial),
    );
    if (!device || (!row.ip && !row.serial)) unmatched.push(row);
    else rows.set(device, [...(rows.get(device) ?? []), row]);
  }
  // A listed device is checked even if the filter did not select it.
  const selected = [...new Set([...input.selected, ...rows.keys()])];

  const sameSerial = duplicates(all, serialOf);
  const sameName = duplicates(all, (d) => (d.sysName ?? "").toLowerCase());
  const firmware = firmwareByType(all);

  const devices = selected.map((d) => {
    const findings: Finding[] = [];
    const add = (check: string, actual: string, expected?: string) =>
      findings.push({ check, actual, ...(expected === undefined ? {} : { expected }) });
    const differs = (check: string, actual: string | null, expected: string | null | undefined) => {
      if (expected && (actual ?? "").trim() !== expected.trim()) add(check, actual ?? "", expected);
    };

    if (d.up === false) add("status", "down");
    if (d.maintenance) add("status", "maintenance");
    if (d.outOfService) add("status", "out of service");
    if (!d.sysName) add("name", "empty sysName");
    if (!d.sitePath || d.sitePath === "/World") add("site", "not assigned to a site");

    const serial = sameSerial.get(serialOf(d));
    if (serial) add("duplicate serial number", serial.join(", "));
    const name = sameName.get((d.sysName ?? "").toLowerCase());
    if (name) add("duplicate sysName", name.join(", "));

    const versions = firmware.get(firmwareGroup(d));
    if (versions && versions.size > 1 && d.firmware) {
      const top = Math.max(...versions.values());
      if ((versions.get(d.firmware) ?? 0) < top || [...versions.values()].every((n) => n === top)) {
        const list = [...versions].map(([v, n]) => `${v} (${n})`).join(", ");
        add("firmware differs within type", d.firmware, list);
      }
    }

    const site = sites.get(d.sitePath ?? "");
    differs("sysLocation vs site", d.sysLocation, site?.sysLocation);
    differs("sysContact vs site", d.sysContact, site?.sysContact);
    differs("policy domain vs site", d.policyDomain, site?.policyDomain);
    if (d.deviceData?.enforceNeeded) add("enforce needed", "XIQ-SE reports unenforced changes");

    const isNacSwitch = nacSwitches?.has(d.ip);
    const group = nacSwitches?.get(d.ip) ?? null;
    // A NAC engine is not a switch of itself.
    if (nacSwitches && site?.nacApplianceGroup && d.deviceDisplayFamily !== "Extreme Control") {
      if (!isNacSwitch) add("NAC switch vs site", "not a NAC switch", site.nacApplianceGroup);
      else differs("NAC engine group vs site", group, site.nacApplianceGroup);
    }

    for (const row of rows.get(d) ?? []) {
      differs("expected site", d.sitePath, row.site);
      differs("expected sysName", d.sysName, row.sysName);
      differs("expected nickName", d.nickName, row.nickName);
      differs("expected sysLocation", d.sysLocation, row.location);
      differs("expected sysContact", d.sysContact, row.contact);
      differs("expected policy domain", d.policyDomain, row.policyDomain);
      differs("expected firmware", d.firmware, row.firmware);
      if (nacSwitches) {
        differs("expected NAC engine group", group, row.engineGroup);
        if (row.nacSwitch !== undefined && row.nacSwitch !== isNacSwitch) {
          add("expected NAC switch", String(isNacSwitch), String(row.nacSwitch));
        }
      }
    }

    return {
      ip: d.ip,
      name: d.nickName || d.sysName || "",
      serial: serialOf(d),
      site: d.sitePath ?? "",
      type: typeOf(d),
      findings,
    };
  });
  return { devices, unmatched };
}
