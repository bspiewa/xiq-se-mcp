/**
 * Made-up data for the fake XIQ-SE. The *shapes and quirks* follow what a lab
 * instance (26.11) returns; every value is invented. Addresses and MACs come from
 * the ranges reserved for documentation (RFC 5737, RFC 7042).
 */

interface DeviceSpec {
  sysName: string;
  family: string;
  subFamily?: string;
  vendor?: string;
  firmware: string;
  site?: string;
  nickName?: string | null;
  onboarding?: string | null;
  up?: boolean;
  location?: string;
  contact?: string;
}

function device(spec: DeviceSpec, index: number) {
  const up = spec.up ?? true;
  return {
    id: index + 1,
    ip: `192.0.2.${index + 1}`,
    sysName: spec.sysName,
    // XIQ-SE returns "" for some devices and null for others.
    nickName: spec.nickName ?? null,
    status: up ? 1 : 0,
    up,
    down: !up,
    unknown: false,
    maintenance: false,
    deviceDisplayFamily: spec.family,
    firmware: spec.firmware,
    sitePath: spec.site ?? "/World/Test",
    sysUpTime: up ? 8_640_000 : 0,
    chassisType: null as string | null,
    outOfService: false,
    sysContact: spec.contact ?? "",
    sysLocation: spec.location ?? "",
    policyDomain: null as string | null,
    deviceData: {
      serialNumber: `MOCK-${String(index + 1).padStart(5, "0")}`,
      family: spec.family,
      subFamily: spec.subFamily ?? "",
      vendor: spec.vendor ?? "Extreme",
      status: spec.onboarding ?? null,
      enforceNeeded: false,
    },
  };
}

const fabric = {
  family: "Universal Platform Fabric Engine",
  subFamily: "Fabric Engine 5520",
  firmware: "9.4.0.0",
  site: "/World/Test/Fabric",
  location: "Test HQ",
  contact: "noc",
  onboarding: "ZTP+ Complete",
};

/** One of each kind: fabric, EXOS, cloud-native AP, third party, Control engine. */
export const DEVICES = [
  { sysName: "fabric-1", ...fabric },
  { sysName: "fabric-2", ...fabric },
  {
    sysName: "exos-1",
    family: "Summit Series",
    subFamily: "EXOS-VM",
    firmware: "33.6.1.14",
    site: "/World/Test/Edge",
    onboarding: "ZTP+ Complete",
  },
  { sysName: "ap-1", family: "XIQ Native", firmware: "10.9r3", nickName: "" },
  { sysName: "ap-2", family: "XIQ Native", firmware: "10.6r1a", up: false },
  {
    sysName: "firewall-1",
    family: "Unknown",
    // Third-party devices report the SNMP enterprise number as the vendor.
    vendor: "enterprises_12356",
    firmware: "FortiWiFi-60E v7.4.0 (GA)",
    nickName: "edge firewall",
  },
  { sysName: "nac-1", family: "Extreme Control", firmware: "26.11.10.77", nickName: "" },
].map(device);

/** A large inventory, to check that results are cut and the cut is reported. */
export function manyDevices(count: number) {
  return Array.from({ length: count }, (_, i) =>
    device({ sysName: `access-${i + 1}`, ...fabric }, i),
  );
}

export const END_SYSTEMS = Array.from({ length: 5 }, (_, i) => ({
  macAddress: `00:00:5E:00:53:0${i}`,
  ipAddress: `198.51.100.${i + 1}`,
  hostName: `laptop-${i + 1}`,
  username: `user${i + 1}`,
  state: "ACCEPT",
  switchIP: "192.0.2.3",
  switchPortId: `${i + 1}`,
}));

/** Values that must never reach the model. */
export const PLANTED_SECRETS = ["planted-auth-secret", "planted-priv-secret", "planted-cli-secret"];

export const CREDENTIAL = {
  credentialName: "default_v3",
  userName: "snmp-user",
  authPassword: PLANTED_SECRETS[0],
  privPassword: PLANTED_SECRETS[1],
};

export const EXECUTIONS = [
  {
    executionId: 1,
    status: "COMPLETED",
    workflowName: "Show version",
    workflowPath: "/Workflows/Test/Show version",
    startTime: 1_790_000_000_000,
    endTime: 1_790_000_009_000,
    message: "",
    // Workflow inputs can carry passwords, so the result filter must catch them.
    variables: { deviceIP: "192.0.2.3", password: PLANTED_SECRETS[2] },
    activityResults: [
      {
        name: "Run command",
        status: "SUCCESS",
        message: "",
        outputType: "STRING",
        output: `ExtremeXOS version 33.6.1.14\nconfigure account admin password=${PLANTED_SECRETS[2]}`,
      },
      {
        name: "Send email",
        status: "FAILED",
        message: "email server has not been configured.",
        outputType: "STRING",
        output: "",
      },
    ],
  },
];

/** The settings of the fabric site: what `audit_devices` compares devices with. */
export const SITES = [
  {
    location: "/World/Test/Fabric",
    siteName: "Fabric",
    sysContact: "noc",
    sysLocation: "Test HQ",
    policyDomain: null,
    nacApplianceGroup: "Default",
  },
];

DEVICES[0]!.deviceData.enforceNeeded = true;

export const WORKFLOWS = [
  {
    id: 10,
    path: "/Workflows/Test/Show version",
    description: "Runs show version.",
    version: 3,
    enabled: true,
    inputs: [
      {
        inputs: [
          { name: "lines", type: "NUMBER", required: false, value: "10" },
          { name: "password", type: "STRING", required: false, value: PLANTED_SECRETS[2] },
          { name: "mcpEnabled", type: "BOOLEAN", required: false, value: "true" },
        ],
      },
    ],
    variables: [
      { name: "lines" },
      { name: "password" },
      { name: "mcpEnabled" },
      { name: "devices" },
    ],
    activities: [{ name: "Run command", activityType: "script" }],
  },
  {
    id: 11,
    path: "/Workflows/Test/Unmarked",
    description: "Not for MCP.",
    version: 1,
    enabled: true,
    inputs: [],
    variables: [{ name: "mcpEnabled", value: "false" }],
    activities: [],
  },
];
