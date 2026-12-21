/**
 * Our own short descriptions for important queries that have none in the schema.
 * They help both search and the model reading the result.
 */
export const DESCRIPTIONS: Record<string, string> = {
  "network.devices":
    "All managed devices (switches, access points): IP, name, status up or down, firmware, site. No filters; filter the result yourself.",
  "network.device": "One managed device by IP address, with details.",
  "network.deviceBySerialNumber": "Find one device by its serial number.",
  "network.deviceVlans": "VLANs and their ports on a device.",
  "network.devicesBySiteLocation": "Devices in one site or location, given its site path.",
  "network.discoveredDevices": "Newly discovered devices that are not yet managed.",
  "network.sites": "All sites (locations).",
  "network.siteTree":
    "Site hierarchy tree with health metrics per site: availability, capacity, port errors, firmware.",
  "accessControl.endSystemByMac":
    "End system (client, host) by MAC address: where it is connected, switch, port, user, state.",
  "accessControl.endSystemByIp": "End system (client, host) by IP address.",
  "accessControl.engines": "NAC (access control) engines, the RADIUS appliances.",
  "accessControl.radiusServers": "Configured RADIUS servers.",
  "accessControl.ldapConfigs": "LDAP and Active Directory connection settings.",
  "accessControl.endSystemInGroups":
    "Unreliable: can return null for a MAC that is in a group (seen on 26.11). To find the groups of a MAC, use accessControl.allGroups and look for it in `values`.",
  "accessControl.group": "One end-system or user group with its entries (members).",
  "accessControl.macLock": "Whether a MAC address is locked to a switch port.",
  "accessControl.switch": "Access control settings of one switch (RADIUS client), by IP address.",
  "inventory.archives":
    "Configuration archives (backups): name, devices, schedule. No configuration content.",
  "administration.serverInfo": "XIQ-SE management server version, start time and uptime.",
  "administration.userConnections": "Users currently logged in to XIQ-SE.",
  "administration.profiles": "Device access profiles with SNMP and CLI credential names.",
  "workflows.activeExecutions": "Workflows (automation scripts, jobs) running now.",
  "workflows.completedExecutions": "Recently finished workflow executions and their results.",
  "workflows.allWorkflows": "Available workflows (automation scripts).",
};
