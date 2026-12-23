/**
 * The `policy` area of the fake XIQ-SE: domains in a "database", a cache of open
 * domains and a lock. All values are invented.
 *
 * Changes go to the open copy and reach the database on save. It copies behaviour
 * seen on 26.11: `dataIdentifier` is the VLAN ID of a new VLAN, `mutateRule` cannot
 * create, a service MODIFY returns no object, a service description is not kept, and
 * "none" reads back as `vlan: null`. A duplicate name of a VLAN, service or role gets " (1)" (not checked).
 */

interface Named {
  name: string;
}

interface MockRule extends Named {
  description: string;
  type: string;
  vlan: { vid: number } | null;
  cos: Named | null;
  trafDesc: { trafDescTypeStr: string; trafDescValueStr: string } | null;
}

interface MockService extends Named {
  global: boolean;
  auto: boolean;
  rules: MockRule[];
}

interface MockRole extends Named {
  description: string;
  vlan: { vid: number } | null;
  cos: Named | null;
  services: { name: string; global: boolean }[];
}

export interface MockDomain {
  vlans: { vid: number; name: string }[];
  services: MockService[];
  roles: MockRole[];
  cos: Named[];
}

function newDomain(): MockDomain {
  return {
    vlans: [{ vid: 1, name: "DEFAULT VLAN" }],
    services: [],
    roles: [],
    cos: [{ name: "Gold" }],
  };
}

export interface MockPolicy {
  /** Saved domains. */
  domains: Map<string, MockDomain>;
  /** Open, possibly unsaved copies. */
  open: Map<string, MockDomain>;
  /** Who holds the lock: null, "me" or somebody else's name. */
  lock: string | null;
  /** Name of an operation that answers ERROR. */
  failOn: string | null;
}

export function mockPolicy(): MockPolicy {
  const lab = newDomain();
  lab.vlans.push({ vid: 30, name: "Staff" });
  lab.services.push(
    {
      name: "Web",
      global: false,
      auto: false,
      rules: [
        {
          name: "HTTPS",
          description: "",
          type: "-5",
          vlan: { vid: 4095 },
          cos: null,
          trafDesc: { trafDescTypeStr: "IP TCP Port Destination", trafDescValueStr: "443" },
        },
      ],
    },
    { name: "Shared", global: true, auto: false, rules: [] },
  );
  lab.roles.push({
    name: "Employee",
    description: "Staff devices",
    vlan: { vid: 30 },
    cos: null,
    services: [{ name: "Web", global: false }],
  });
  return { domains: new Map([["Campus", lab]]), open: new Map(), lock: null, failOn: null };
}

type Input = Record<string, unknown>;

interface Mutation {
  domainName: string;
  mutationType: "CREATE" | "MODIFY" | "DELETE";
  dataIdentifier?: unknown;
  mutationData: Input;
}

const ok = { status: "SUCCESS", message: "", result: { isSuccess: true, msg: "" } };
const error = (message: string) => ({
  status: "ERROR",
  message,
  result: { isSuccess: false, msg: message },
});

/** As saved on 26.11: -1 (none) reads back as null, 0 (deny) and 4095 (permit) as such. */
function vlanAction(value: string): { vid: number } | null {
  const vid = Number(value);
  return vid === -1 ? null : { vid };
}

interface RuleData {
  name: string;
  description?: string;
  vlan?: string;
  cos?: string;
  trafDesc?: Record<string, object>;
}

function applyRule(rule: MockRule, data: RuleData): void {
  rule.description = data.description ?? rule.description;
  if (data.vlan !== undefined) rule.vlan = vlanAction(data.vlan);
  if (data.cos !== undefined) rule.cos = { name: data.cos };
  if (data.trafDesc) {
    const [type, value] = Object.entries(data.trafDesc)[0] ?? ["", {}];
    rule.trafDesc = { trafDescTypeStr: type, trafDescValueStr: JSON.stringify(value) };
  }
}

function freeName(wanted: string, taken: Named[]): string {
  return taken.some((t) => t.name === wanted) ? `${wanted} (1)` : wanted;
}

export function policyRoot(state: MockPolicy) {
  const lockInfo = () => ({
    domainLocked: state.lock !== null,
    domainLockedByMe: state.lock === "me",
    domainLockedBy: state.lock,
  });
  const source = (input: { domainName: string; fromDatabase?: boolean }) =>
    (input.fromDatabase ? undefined : state.open.get(input.domainName)) ??
    state.domains.get(input.domainName);
  const list =
    <K extends keyof MockDomain>(key: K) =>
    ({ input }: { input: { domainName: string; fromDatabase?: boolean } }) => {
      const domain = source(input);
      if (!domain) return { ...error("no such domain"), data: null };
      return { ...ok, result: { ...ok.result, ...lockInfo() }, data: domain[key] };
    };

  /** Every change of an object: needs the domain open, and can be made to fail. */
  const mutate =
    (operation: string, apply: (domain: MockDomain, m: Mutation) => object) =>
    ({ input }: { input: Mutation }) => {
      if (state.failOn === operation) return error(`${operation} failed in the mock`);
      const domain = state.open.get(input.domainName);
      return domain ? apply(domain, input) : error("domain is not open");
    };

  return {
    domainNames: () => [...state.domains.keys()],
    vlans: list("vlans"),
    services: list("services"),
    roles: list("roles"),
    cosList: list("cos"),
    openDomain: ({ input }: { input: { name: string } }) => {
      const domain = state.domains.get(input.name);
      if (!domain) return error("no such domain");
      state.open.set(input.name, structuredClone(domain));
      return { ...ok, result: { ...ok.result, ...lockInfo() } };
    },
    closeDomain: ({ input }: { input: { name: string; discardChanges?: boolean } }) => {
      const open = state.open.get(input.name);
      const saved = state.domains.get(input.name);
      if (!input.discardChanges && JSON.stringify(open) !== JSON.stringify(saved)) {
        return error("domain is modified");
      }
      state.open.delete(input.name);
      return ok;
    },
    mutateDomainCreateDelete: ({
      input,
    }: {
      input: { domainName: string; mutationType: string };
    }) => {
      if (input.mutationType !== "CREATE") return error("only CREATE in the mock");
      if (state.domains.has(input.domainName)) return error("domain exists");
      state.domains.set(input.domainName, newDomain());
      return ok;
    },
    lockDomain: () => {
      if (state.lock !== null) return error("Conflict");
      state.lock = "me";
      return ok;
    },
    unlockDomain: () => {
      if (state.lock === "me") state.lock = null;
      return ok;
    },
    saveDomain: ({ input }: { input: { name: string } }) => {
      if (state.failOn === "saveDomain") return error("saveDomain failed in the mock");
      const open = state.open.get(input.name);
      if (!open) return error("domain is not open");
      state.domains.set(input.name, structuredClone(open));
      return ok;
    },
    mutateVlan: mutate("mutateVlan", (domain, m) => {
      const vid = m.dataIdentifier as number;
      const { name } = m.mutationData as { name: string };
      let vlan = domain.vlans.find((v) => v.vid === vid);
      if (m.mutationType === "CREATE") {
        vlan = { vid, name: freeName(name, domain.vlans) };
        domain.vlans.push(vlan);
      } else if (!vlan) return error("no such VLAN");
      else vlan.name = name;
      return { ...ok, data: vlan };
    }),
    mutateService: mutate("mutateService", (domain, m) => {
      const data = m.mutationData as { name?: string; addRules?: RuleData[] };
      if (m.mutationType === "CREATE") {
        const service = {
          name: freeName(data.name ?? "", domain.services),
          global: false,
          auto: false,
          rules: [],
        };
        domain.services.push(service);
        return { ...ok, data: service };
      }
      const id = m.dataIdentifier as Named;
      const service = domain.services.find((s) => s.name === id.name);
      if (!service) return error("no such service");
      for (const added of data.addRules ?? []) {
        if (service.rules.some((r) => r.name === added.name)) return error("Name in use.");
        const rule: MockRule = {
          name: added.name,
          description: "",
          type: "-5",
          vlan: null,
          cos: null,
          trafDesc: null,
        };
        applyRule(rule, added);
        service.rules.push(rule);
      }
      return { ...ok, data: null };
    }),
    mutateRule: mutate("mutateRule", (domain, m) => {
      const id = m.dataIdentifier as { service: string; name: string };
      const service = domain.services.find((s) => s.name === id.service);
      if (!service) return error("no such service");
      if (m.mutationType === "CREATE") return error("NullPointerException:null");
      const rule = service.rules.find((r) => r.name === id.name);
      if (!rule) return error("no such rule");
      applyRule(rule, m.mutationData as unknown as RuleData);
      return { ...ok, data: rule };
    }),
    mutateRole: mutate("mutateRole", (domain, m) => {
      const data = m.mutationData as {
        name?: string;
        description?: string;
        vlan?: string;
        cos?: string;
        addServices?: { name: string; global: boolean }[];
      };
      let role = domain.roles.find((r) => r.name === m.dataIdentifier);
      if (m.mutationType === "CREATE") {
        role = {
          name: freeName(data.name ?? "", domain.roles),
          description: "",
          vlan: null,
          cos: null,
          services: [],
        };
        domain.roles.push(role);
      }
      if (!role) return error("no such role");
      role.description = data.description ?? role.description;
      if (data.vlan !== undefined) role.vlan = vlanAction(data.vlan);
      if (data.cos !== undefined) role.cos = { name: data.cos };
      for (const service of data.addServices ?? []) {
        if (!domain.services.some((s) => s.name === service.name)) return error("no such service");
        role.services.push(service);
      }
      return { ...ok, data: role };
    }),
  };
}
