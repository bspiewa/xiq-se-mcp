/**
 * The fixed queries behind `audit_devices`, and the shapes they return.
 * None of them selects a secret field (no `fabricAuthKey`, no custom variables).
 */
import type { NbiClient } from "../nbi/client.js";

export const DEVICES_QUERY = `query InventoryDevices { network { devices {
  ip sysName nickName deviceDisplayFamily chassisType firmware sitePath up maintenance outOfService
  sysContact sysLocation policyDomain
  deviceData { serialNumber subFamily enforceNeeded }
} } }`;

export const SITES_QUERY = `query InventorySites { network { sites {
  location sysContact sysLocation policyDomain nacApplianceGroup
} } }`;

export const NAC_SWITCHES_QUERY = `query InventoryNacSwitches { accessControl { allSwitches {
  key value { nacApplianceGroup }
} } }`;

export interface Device {
  ip: string;
  sysName: string | null;
  nickName: string | null;
  deviceDisplayFamily: string | null;
  chassisType: string | null;
  firmware: string | null;
  sitePath: string | null;
  up: boolean | null;
  maintenance: boolean | null;
  outOfService: boolean | null;
  sysContact: string | null;
  sysLocation: string | null;
  policyDomain: string | null;
  deviceData: {
    serialNumber: string | null;
    subFamily: string | null;
    enforceNeeded: boolean | null;
  } | null;
}

export interface Site {
  location: string;
  sysContact: string | null;
  sysLocation: string | null;
  policyDomain: string | null;
  nacApplianceGroup: string | null;
}

export async function fetchDevices(client: NbiClient): Promise<Device[]> {
  const data = await client.query<{ network: { devices: Device[] | null } }>(DEVICES_QUERY);
  return data.network.devices ?? [];
}

export async function fetchSites(client: NbiClient): Promise<Map<string, Site>> {
  const data = await client.query<{ network: { sites: Site[] | null } }>(SITES_QUERY);
  return new Map((data.network.sites ?? []).map((s) => [s.location, s]));
}

/** NAC switches by IP address, with their engine group. */
export async function fetchNacSwitches(client: NbiClient): Promise<Map<string, string | null>> {
  const data = await client.query<{
    accessControl: {
      allSwitches: { key: string; value: { nacApplianceGroup: string | null } | null }[] | null;
    };
  }>(NAC_SWITCHES_QUERY);
  return new Map(
    (data.accessControl.allSwitches ?? []).map((s) => [s.key, s.value?.nacApplianceGroup ?? null]),
  );
}
