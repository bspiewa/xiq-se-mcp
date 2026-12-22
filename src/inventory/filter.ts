/** Choosing devices the way the GUI device tree does: by site, location, device type, … */
import { z } from "zod";
import type { Device } from "./data.js";

const text = z.string().trim().min(1).max(255);

export const filterSchema = z.strictObject({
  site: text
    .optional()
    .describe('Site path (e.g. "/World/HQ") or site name; its subsites are included'),
  location: text.optional().describe("Part of sysLocation (case ignored)"),
  deviceType: text
    .optional()
    .describe('Part of the device family, e.g. "Fabric Engine" or "Summit Series" (case ignored)'),
  contact: text.optional().describe("Part of sysContact (case ignored)"),
  ips: z.array(text).max(500).optional().describe("Only these IP addresses"),
});

export type Filter = z.infer<typeof filterSchema>;

const contains = (value: string | null, part: string) =>
  (value ?? "").toLowerCase().includes(part.toLowerCase());

function inSite(sitePath: string | null, site: string): boolean {
  const path = (sitePath ?? "").toLowerCase();
  const wanted = site.toLowerCase().replace(/\/+$/, "");
  // A full path matches from the root; a bare name matches any level of the path.
  return wanted.startsWith("/")
    ? path === wanted || path.startsWith(`${wanted}/`)
    : path.split("/").includes(wanted);
}

export function selectDevices(devices: Device[], filter: Filter = {}): Device[] {
  return devices.filter(
    (d) =>
      (!filter.site || inSite(d.sitePath, filter.site)) &&
      (!filter.location || contains(d.sysLocation, filter.location)) &&
      (!filter.deviceType || contains(d.deviceDisplayFamily, filter.deviceType)) &&
      (!filter.contact || contains(d.sysContact, filter.contact)) &&
      (!filter.ips || filter.ips.includes(d.ip)),
  );
}
