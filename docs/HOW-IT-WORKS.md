# How it works

XIQ-SE exposes about 270 GraphQL operations. Instead of one MCP tool per operation, the server offers a few generic
tools that cover the whole NBI:

1. the assistant describes what it needs → `search_api` returns matching operations with a ready-to-edit query,
2. it adjusts the fields and sends the query → `run_query` validates and runs it, read-only,
3. it explains a type it is unsure about → `describe_type`.

Design principles (details in [DESIGN.md](DESIGN.md)):

- **One server, many profiles.** One profile = one XIQ-SE instance (e.g. one customer). Every tool call must name its
  profile; there is no "current" profile, so a call cannot silently hit the wrong customer.
- **Read-only by default.** `run_query` refuses mutations. So are queries that change server state, and fields that return
  secrets (passwords, keys, community strings). Secret values are also filtered out of results.
- **Secrets stay in the OS credential store** (Keychain / Credential Manager / Secret Service), never in the profiles file.
- **No telemetry.** The server talks only to the XIQ-SE instances you configure. Every NBI call is appended to a local
  JSONL audit log.
- Data from the network (device names, descriptions) is treated as untrusted content, not as instructions.

## Architecture

```mermaid
flowchart LR
    user([Administrator]) <--> client["MCP client<br/>Claude Desktop / Claude Code"]
    client <-->|"MCP over stdio"| server

    subgraph server["xiq-se-mcp (Node.js, runs on your machine)"]
        direction TB
        tools["Tools<br/>list_profiles · check_connection<br/>search_api · describe_type · run_query<br/>audit_devices<br/>plan_change · apply_change · plan_custom_mutation"]
        subgraph schema["Schema layer (per profile)"]
            direction TB
            store["Schema store<br/>parsed SDL + operation index<br/>(cached in memory)"]
            search["Search<br/>BM25 + synonyms<br/>queries and mutations ranked separately"]
            guard["Guard<br/>validate against schema<br/>operation allowlist<br/>refuse secret fields"]
            filter["Result filter<br/>redact secrets<br/>cap response size"]
        end
        profiles["Profiles<br/>profiles.json + OS keychain"]
        nbi["NBI client<br/>OAuth2 / Basic · TLS options<br/>GraphQL variables"]
        audit[("Audit log<br/>JSONL")]

        tools --> store
        tools --> search
        tools --> guard
        tools --> filter
        tools --> profiles
        tools --> nbi
        nbi --> audit
    end

    nbi <-->|"HTTPS /nbi/graphql<br/>+ schema.idl"| xiq["XIQ-SE instance<br/>(one per profile)"]
```

## Tools

Every tool except `list_profiles` takes a required `profile` argument. `plan_change` and `apply_change` exist only when some profile is in
write mode, and `plan_custom_mutation` only when some profile also has custom mutations on; all other tools are read-only.

| Tool                   | What it does                                                                                                                             |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `list_profiles`        | Lists configured profiles (host, mode). Reads no secrets.                                                                                |
| `check_connection`     | Logs in and reports the XIQ-SE version and the account's roles.                                                                          |
| `search_api`           | Finds NBI operations for a task described **in English**. Returns ranked queries and, separately, mutations, each with a query template. |
| `describe_type`        | Shows the fields of a GraphQL type, enum or input.                                                                                       |
| `run_query`            | Runs one read-only GraphQL query. Values go in `variables`. Refuses mutations, state-changing queries and secret fields.                 |
| `audit_devices`        | Checks inventory data of all or filtered devices against their sites, each other and expected values. Read-only.                         |
| `plan_change`          | Checks the current state and describes one change. Changes nothing and returns a one-time token.                                         |
| `apply_change`         | Sends the planned change. The token is valid for 10 minutes, once, for the same profile.                                                 |
| `plan_custom_mutation` | A mutation written by the assistant, checked and shown as a plan; applied with `apply_change`. Off by default.                           |

Large results are cut to about 40 000 characters, and the cut is reported.

## What needs advanced installation

The [Claude Desktop bundle](../README.md#install-in-claude-desktop) covers one XIQ-SE instance: read mode, and write mode
with its _Allow changes_ switch, including workflows. Two things need the [advanced installation](INSTALL.md) (built from
source, run with Node.js):

- **Several XIQ-SE instances:** profiles are created on the command line.
- **Custom mutations:** switched on per profile on the command line, and supported only with Claude Code.

## Read mode

The default. Nothing in XIQ-SE changes.

### Queries

```mermaid
sequenceDiagram
    autonumber
    actor U as Administrator
    participant C as MCP client (LLM)
    participant S as xiq-se-mcp
    participant X as XIQ-SE (profile "lab")

    U->>C: "Which devices are offline?"
    C->>S: search_api(profile="lab", query="devices offline")
    opt first use of this profile
        S->>X: GET /nbi/graphql/schema.idl
        X-->>S: schema (kept in memory)
    end
    S-->>C: ranked operations + query templates
    C->>S: run_query(profile="lab", query, variables)
    S->>S: parse and validate, allowlist, refuse secret fields
    alt query not allowed
        S-->>C: tool error with the reason
    else allowed
        S->>X: POST /nbi/graphql (token, variables)
        X-->>S: JSON data
        S->>S: redact secrets, cap size, write audit entry
        S-->>C: [lab] result
    end
    C-->>U: answer
```

### Device audit

`audit_devices` is a quick read-only check of the XIQ-SE inventory. One call covers all devices or a filtered subset
(site, location, device type, contact, IP addresses) and returns a list of inconsistencies. It changes nothing and does
not look at running-config.

On its own it reports:

- devices that are down, in maintenance or out of service, without a site or without a name,
- duplicate serial numbers and names,
- different firmware within one device type,
- location, contact, policy domain and NAC engine group that differ from the site settings (skipped when the site has no
  value),
- the "enforce needed" flag (without saying what differs).

Against your own list (e.g. a CSV file) it checks whether each device is in XIQ-SE and has the expected site, name,
firmware and NAC group. A list can also give the location, contact, policy domain, nickname and whether the device should
be a NAC switch.

It queries `network.devices`, `network.sites` and `accessControl.allSwitches`. The data comes from the XIQ-SE database, so
firmware and status are from the last time XIQ-SE read the device, not live. The same could be assembled from several
`run_query` calls, but here code does the comparisons, so results are repeatable. It is most useful for deployment
acceptance or for checking an inventory against a list.

## Write mode

Enable it for one profile with `profile modify <name> --mode write` and restart the server. Switching the profile back
with `--mode read-only` blocks changes at once.

### Plan and apply

Every change goes in two steps: `plan_change` reads the current state and describes the change, and `apply_change` sends
it. The assistant is told to show you the plan and wait for your agreement. The assistant picks from the changes below and
fills in the values; it does not write the mutation itself (except in [custom mutations](#custom-mutations--danger-zone)
mode).

### End systems and devices

- Add or remove a MAC address in an end-system group.
- Reauthenticate an end system.
- Rediscover devices.
- Archive device configurations.

### Service Definitions

- Add or remove a VLAN.
- Add many rows at once (definition, application, VLAN, L2 service with I-SID). Missing parts are created, names that
  differ are fixed.
- Remove an L2 service and optionally its VLAN.

**Service Definitions are written to the XIQ-SE database only.** The change does not reach the switches until you push the
Service Definition in the XIQ-SE GUI (_Configure Device_ menu). A VLAN that an L2 service still uses is not removed:
remove the service first. A change made of several steps (such as adding rows) stops at the first failure and says how
many steps were applied; plan the same rows again to continue.

### Policy Domains

- Create a Policy Domain.
- Add or modify VLANs, services, rules and roles, in one plan with one save.

Nothing is removed, enforced or assigned to devices. Rules cannot be disabled and services get no description (XIQ-SE
does not save either through the NBI).

**Saving a Policy Domain changes how Fabric switches behave at once:** they turn the domain's configuration into dynamic
ACLs when NAC authenticates a user. EXOS switches change only after _Enforce_ in the XIQ-SE GUI. A domain locked by
someone else is left alone, and if a step fails before the save, nothing in the domain is saved (a domain created by the
same plan stays, empty).

### Workflows

The assistant can start a XIQ-SE workflow and show its result. It needs write mode, not custom mutations, and you approve
the plan like any other change.

Only a workflow marked for it can be started: in the XIQ-SE GUI add a variable `mcpEnabled` (scope Workflow, type Boolean,
value `true`) to the workflow. A built-in workflow has to be copied first (right-click, _Save As_).

**A workflow is a script and can change your switches.** The server cannot check what it does, so mark only workflows you
know, and remember that the mark applies to everyone who connects to that XIQ-SE.

The assistant waits up to 45 seconds; for a longer run it gives you the execution number. Passwords and keys cannot be
passed as inputs.

### Custom mutations — DANGER ZONE

> **DANGER ZONE.** Off by default. This is the least protected mode: the assistant writes the mutation, and the server can only check its
> form. **It is supported only with Claude Code** (a profile switched on with the command line). It is not offered in the
> Claude Desktop extension form and is not tested there. Use it on a lab or with a customer's explicit agreement, and read
> every plan.

For a change not listed above, switch on `profile modify <name> --mode write --custom-mutations on` (you confirm by typing
the profile name; restart the server). The assistant can then write a mutation itself with `plan_custom_mutation`, you read
it in the plan and approve it with `apply_change`. The server checks only that the mutation is valid for this
instance's schema and that it:

- is one mutation, with every value passed as a variable;
- removes nothing: names such as `delete…` or `remove…`, and values such as `REMOVE`, `REPLACE`, `RESET_ADD` or `CLEAR`, are refused;
- touches no secret field and sends no free-form `Json` value.

It **cannot** tell what the mutation does in your network, so read the plan. `--custom-mutations off` or `--mode read-only`
turns the mode off at once.

The Claude Desktop form has no switch for it, on purpose. The advanced setup (a profile with custom mutations on, or
`XIQSE_CUSTOM_MUTATIONS` in a JSON configuration) also works in Claude Desktop, but that is not supported or tested.
