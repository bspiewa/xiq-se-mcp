# xiq-se-mcp — Design Brief

> Status: scaffold done (roadmap step 1, tool `check_connection`). Next step: validate against a lab XIQ-SE instance, then network read tools.

## 1. Goal

An **unofficial, open-source MCP server** that lets network administrators operate
**ExtremeCloud IQ – Site Engine (XIQ-SE)** through natural-language requests in
Claude Desktop / Claude Code, using the XIQ-SE **Northbound Interface (NBI, GraphQL)**.

Primary use case: a network consultant working at many customer sites who wants, without
clicking through the GUI:

- fast **inventory**,
- **verification of reported alarms / errors** (is the reported problem real, since when, what else is affected),
- **diagnostics** (devices, ports, VLANs, end systems, workflow results),
- **careful changes** (write-gated, plan → apply).

Non-goals (for now): FlexView, configuration restore, an ExtremeConnect (WAR) deployment.

## 2. Phases

| Phase | Scope                                                                     | Status                           |
| ----- | ------------------------------------------------------------------------- | -------------------------------- |
| 1     | Local MCP server on the admin's laptop (stdio), no changes to XIQ-SE code | **Current**                      |
| 2     | Port as an ExtremeConnect module (Java WAR on the XIQ-SE server)          | Deferred; may port to Java later |

Phase 1 must stay easy to install (MCPB one-click / `npx xiq-se-mcp`) and must not require modifying the XIQ-SE server.
Optional exception: importing companion **workflows** into XIQ-SE (a supported config change).

## 3. Key decisions

| Topic                 | Decision                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Language / SDK        | **TypeScript** on Node.js LTS (≥20), official `@modelcontextprotocol/sdk`, `zod` for input/output schemas, `fetch` + `Agent` from the `undici` package for TLS options (Node's global fetch does not reliably accept an Agent from another undici version). TypeScript pinned to 6.0.x until typescript-eslint supports 7.x. Keep code idiomatic but readable |
| Transport             | stdio                                                                                                                                                                                                                                                                                                                                                                                             |
| Distribution          | **MCPB bundle** for one-click Claude Desktop install (Desktop ships Node, secrets in OS keychain via `user_config`) — main reason for choosing TypeScript; also published to npm and runnable via `npx xiq-se-mcp` (Claude Code). Package/bin name `xiq-se-mcp`                                                                                                                                   |
| Instances             | **One server, many profiles; one profile = one XIQ-SE instance** (changed 2026-12-17, was one process per instance). Every tool takes a required `profile` argument. No "current" profile, no default, no switching, so a call can never silently hit the wrong customer. Each profile has its own client, token, TLS settings and audit log                                                      |
| Writes                | **Disabled by default**, enabled per profile (`enableWrites`). Write tools are registered only if some profile enables writes, and must check the flag of the profile named in the call                                                                                                                                                                                                           |
| Write confirmation    | Both: MCP `destructiveHint` annotation (host asks the user) **and** two-step `plan_change` → `apply_change(token)`                                                                                                                                                                                                                                                                                |
| TLS                   | Customers use self-signed certs → verification **off by default**, with a loud warning; optional `XIQSE_CA_CERT` to pin a CA                                                                                                                                                                                                                                                                      |
| Audit                 | Every call (query, timestamp, result status) appended to a local JSONL audit log                                                                                                                                                                                                                                                                                                                  |
| Telemetry             | None. The server talks only to the configured XIQ-SE                                                                                                                                                                                                                                                                                                                                              |
| Scale                 | Typically ≤200 devices, rarely >500 → pagination + field selection; large dumps go to file export                                                                                                                                                                                                                                                                                                 |
| License / name        | `xiq-se-mcp`, MIT, "Unofficial — not affiliated with Extreme Networks"                                                                                                                                                                                                                                                                                                                            |
| Language of code/docs | English everywhere (public GitHub project)                                                                                                                                                                                                                                                                                                                                                        |

## 4. XIQ-SE NBI facts (verified from docs + Extreme's ExtremeScripting repo)

- Endpoint: `POST https://<host>:8443/nbi/graphql` (port configurable)
- Auth (default): OAuth2 client credentials
  `POST /oauth/token/access-token?grant_type=client_credentials` with Basic `clientId:secret`.
  Client is created in _Administration → Client API Access_.
  Returns a JWT (`exp`, `iat`, `roles` claim) → renew at ~90% of lifetime; read `roles` to warn if the account can write.
- Auth (alternative): HTTP Basic with user/password — supported by Extreme's Go client; we support it too.
- Schema download: `GET /nbi/graphql/schema.idl` → basis for `search_schema` / `describe_type` and an MCP resource.
- Errors: HTTP 200 with GraphQL `errors[]`; mutations return `{ status: SUCCESS|..., message }`. Map both to clear tool errors.
- Required XIQ-SE capability: "Northbound API → Northbound Interface" (+ Policy / Access Control capabilities for those areas).
- Root query fields: `network`, `accessControl` (GUI "Control"), `policy`, `inventory`, `workflows`, `administration`.
- Always use **GraphQL variables** — never string-concatenate values into queries (Extreme's sample code does; we don't).

Reference: https://github.com/extremenetworks/ExtremeScripting/tree/master/XMC_XIQ-SE/nbi_clients
Schema docs: https://documentation.extremenetworks.com/XIQ-SE_API/25.5.10/GraphQLschema/index.html

### Relevant schema pieces

- `network`: `devices`, `device(ip)`, `deviceBySerialNumber`, `devicesBySiteLocation(location)`, `deviceVlans(ip)`,
  `sites`, `siteByLocation`, `siteTree`, `discoveredDevices`.
  `Device` has e.g. `ip, sysName, nickName, deviceDisplayFamily, firmware, sitePath, status, up/down, sysUpTime, deviceData{serialNumber,family,subFamily}`.
  Mutations: `rediscoverDevices`, `readDevices`, `createSite/deleteSite/modifySite`, `configureDevice`, ...
- `accessControl`: `endSystemInfoByMac(macAddress)`, `allGroups`, `group(name)`, `endSystemCategoryGroupNames`.
  Mutations: `addMACToEndSystemGroup`, `removeMACFromEndSystemGroup`, `reauthenticate`, `createGroup/deleteGroup`.
- `workflows`: `allWorkflows(path, scope)`, `workflow(id)`, `activeExecutions`, `completedExecutions`, `execution(executionId)`.
  Mutations: `startWorkflow({id|path, variables: Json})` → `executionId`; `stopWorkflow`.
  `ExecutionResult.activityResults[].output / deviceResults` carry results.
- `inventory`: `archives` (metadata only — **no config content**). Mutation `createArchive` ("perform inventory archive on one or more devices").
- Not in NBI: CLI execution, config content retrieval, config restore, FlexView.

### Verified in the lab (XIQ-SE 26.02.10.41, 2026-10-28, no devices yet)

- HTTP Basic auth works for both `POST /nbi/graphql` and `GET /nbi/graphql/schema.idl` (SDL, ~217 KB, 468 types; header comment states the XIQ-SE version).
- `administration.serverInfo { version startTime upTime … }` returns the server version → shown by `check_connection`.
- `Device.status` is `Int` (plus booleans `up`, `down`, `unknown`, `maintenance`, `outOfService`); `DeviceData.status` is `String`.
- `network.devices` takes **no arguments** (no pagination, no filter) → filter and page on our side; `device(ip)` is the only direct lookup (returns `null` for an unknown IP). By name only via client-side filtering of `devices`.
- `network.siteTree` (`Json`) carries per-site health metrics in `chartData`: `availability.device`, `availability.site`, `capacity.errors` (port health), `capacity.usage`, `configuration.firmware` (reference firmware), `configuration.archive`, `rfqi.*` (AP quality) — each with `value/totalValue` and `impactStatus`.
- **No alarm or event-log query in the NBI.** `ALARM` appears only as a workflow `TaskScope` / `VariableScope` (workflows can be triggered by alarms).
- Mutation outputs share `{ status: MutationStatus (SUCCESS | ERROR | MIXED_RESULTS | PENDING), message, errorCode, operationId, results }`. `MIXED_RESULTS` must be reported as partial failure.
- `createArchive(input: { archives: [{ id?, ipAddress?, archiveName?, archiveDescription? }] })` — both forms exist; semantics still to test with a device.
- GraphQL validation error example: `Validation error of type FieldUndefined: Field 'devicesX' in type 'Network' is undefined @ 'network/devicesX'` (HTTP 200, mapped to `graphql` error).
- The lab ships many system workflows under `/Workflows/System/...` (`allWorkflows` returns `id, name, path, category`).
- **OAuth verified:** token response is `{ access_token, token_type: "bearer" }` — **no `expires_in`**. The token is an RS256 JWT
  with claims `sub` (client id), `iss: "xiqse"`, `iat`, `nbf`, `exp`, `jti`, `roles` (array, e.g. `["NetSightUser"]` — the
  role assigned to the API client), `longLived: false`. Lifetime **600 s** → we renew after 540 s.
- Token endpoint with wrong or missing client credentials: **HTTP 401 with an HTML login page** (not JSON).
- `/nbi/graphql` without a token or with an invalid one: **HTTP 401 + HTML login page**, also for `{ __typename }` — so
  `check_connection` really proves authentication, and the client's "401 → renew token → retry once" path applies.
- A token 615 s after `iat` (past `exp`) was **still accepted** — XIQ-SE apparently does not enforce `exp` strictly (or
  allows leeway). We still renew at 90% of the lifetime; do not rely on expired tokens.
- **Results are silently filtered by the account's role:** `allWorkflows` returned dozens of workflows for `root` (Basic) but
  `[]` for an OAuth client with role `NetSightUser`. An empty list therefore does not prove that nothing exists — tools must
  say "empty (may be limited by the account's permissions)" and `check_connection` shows the roles.

## 5. Tool design (hybrid pattern)

Curated tools for frequent tasks + generic tools for the long tail of the schema.

### Read-only (`readOnlyHint: true`)

| Area           | Tool                                                   | Purpose                                                                       |
| -------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------- |
| Network        | `inventory_summary`                                    | Counts by status / family / firmware / site — the "quick inventory" tool      |
|                | `list_devices`                                         | Filters: site, status, family, firmware, free text; compact table; pagination |
|                | `get_device`                                           | Details by IP or name                                                         |
|                | `get_device_vlans`                                     | VLANs / ports of a device                                                     |
|                | `list_sites`                                           | Site tree                                                                     |
|                | `export_inventory`                                     | Full inventory to CSV (XLSX optional) in `XIQSE_OUTPUT_DIR`                   |
| Access Control | `find_end_system`                                      | By MAC / IP / username: groups, custom fields, profile                        |
|                | `list_end_system_groups`, `get_end_system_group`       | Groups and members                                                            |
| Generic        | `search_schema`, `describe_type`                       | Search `schema.idl`                                                           |
|                | `run_query`                                            | Arbitrary GraphQL `query`; mutations rejected by parser                       |
| Workflow       | `list_workflows`, `describe_workflow`, `get_execution` | Read workflow definitions and results                                         |

### Write (registered only if a profile has `enableWrites`)

- `plan_change` / `apply_change(token)` (`destructiveHint: true`)
- Initial supported changes: add/remove MAC in end-system group, `reauthenticate`, `rediscoverDevices`, `createArchive` (backup)
- `run_workflow` — treated as write (workflows can do anything), except an allowlist of read-only workflows from config.
  Waits ~30 s with progress notifications, else returns `executionId` for `get_execution`.

### Output

Concise text for the model + `structuredContent` with `outputSchema`.
Device/end-system strings (sysName, sysDescr, port descriptions…) are untrusted data — mark them as data, never as instructions.

### Prompts (slash commands) and resources

- Prompts: `/inventory-report`, `/troubleshoot-endpoint <mac>`, `/site-overview <site>`
- Resource: `schema.idl`

## 6. Companion XIQ-SE workflows (optional, later stage)

Shipped in the repo for import into XIQ-SE; tools appear only if the server detects them.

- `MCP / Run Show Commands` — input `deviceIP`, `commands[]`; **server-side allowlist** (only `show …`); uses XIQ-SE CLI profiles (no switch credentials in MCP). Backs tool `run_show_commands` (read-only).
- `MCP / Get Archived Config` — return latest archived config (feasibility: can workflow scripts read archive files?). Fallback: `show running-config` via the tool above. Enables "what changed since yesterday" diffs.
- Config commands workflow — write-gated, two-step confirm.
- Restore: **out of scope** (too destructive).

## 7. Configuration

### Profiles (normal use)

Managed with `xiq-se-mcp profile add | list | test | remove`. `add` prompts for the client secret / password,
checks the login and saves only if it works (`--no-check` skips the check). Restart the MCP server after a change.

- `~/.xiq-se-mcp/profiles.json` (or `XIQSE_PROFILES_FILE`): host, port, auth type, client ID / username, TLS,
  `outputDir`, `enableWrites`, `readOnlyWorkflows`. Unknown keys are rejected, so a secret cannot be put there by mistake.
- Secret: OS credential store (Keychain / Credential Manager / Secret Service) via `@napi-rs/keyring`, service
  `xiq-se-mcp`, account = profile name. Read on first use of the profile; a failure affects only that profile.
- Profile names are lowercase, because they are also file names (audit log, output folder).
- On macOS the Keychain may ask for permission when a different Node binary (e.g. the one in Claude Desktop) reads the secret.

With profiles, only `XIQSE_LOG_LEVEL`, `XIQSE_TIMEOUT_MS` and `XIQSE_PROFILES_FILE` are read from the environment.

### Environment variables (single instance, no profiles file)

Used when `XIQSE_HOST` is set; the profiles file is then ignored. Useful for CI and quick tests.

| Var                                      | Meaning                                                               |
| ---------------------------------------- | --------------------------------------------------------------------- |
| `XIQSE_HOST`, `XIQSE_PORT` (8443)        | Instance address                                                      |
| `XIQSE_CLIENT_ID`, `XIQSE_CLIENT_SECRET` | OAuth client credentials                                              |
| `XIQSE_AUTH`                             | `oauth` (default) or `basic` (`XIQSE_USERNAME`/`XIQSE_PASSWORD`)      |
| `XIQSE_LABEL`                            | Instance label shown in every result (avoid mixing customers)         |
| `XIQSE_OUTPUT_DIR`                       | Per-customer working folder for exports                               |
| `XIQSE_ENABLE_WRITES`                    | `false` by default                                                    |
| `XIQSE_READONLY_WORKFLOWS`               | Allowlist of workflow paths runnable without write mode               |
| `XIQSE_CA_CERT`                          | Optional CA (PEM path) to verify TLS; implies verification            |
| `XIQSE_TLS_VERIFY`                       | `false` by default; `true` verifies against system CAs                |
| `XIQSE_AUDIT_LOG`                        | Path of JSONL audit log (default `~/.xiq-se-mcp/audit-<label>.jsonl`) |
| `XIQSE_LOG_LEVEL`                        | `debug` / `info` (default) / `warn` / `error`; logs go to stderr      |
| `XIQSE_TIMEOUT_MS`                       | Per-request timeout, default 30000                                    |

## 8. Roadmap

1. Scaffold: npm + TypeScript (strict, ESM), `src/` layout, `tsx` for dev, `vitest` for tests, ESLint + Prettier, NBI client (OAuth + renewal, Basic, TLS options, GraphQL variables, error mapping), audit log — **done**, plus read-only `check_connection` tool; profiles with secrets in the OS credential store — **done**
2. Network read tools + `inventory_summary` + export
3. Access Control read tools
4. Generic schema tools + `run_query`
5. Prompts
6. Mock GraphQL server (from `schema.idl` dump) for CI + eval set of natural-language prompts → expected tool calls
7. Write mode (plan/apply) for initial mutations
8. Workflow tools, then companion workflows (CLI show, archived config)
9. MCPB packaging (per-platform keyring binaries; how Desktop-only users without Node add profiles), README, CONTRIBUTING, release

## 9. Open questions (to verify in the lab)

- Meaning of the `Device.status` integer values (needs devices in the lab)
- `createArchive`: runs an existing archive by `id` or creates a new one for `ipAddress`? (both fields exist; test with a device)
- Workflow result format in `activityResults.output` for CLI output
- Can workflow scripts read Inventory Manager archive files?
- Target platforms for show-command allowlist (EXOS/Switch Engine, VOSS/Fabric Engine, others)
- Which customer workflows (if any) to allowlist as read-only
- CSV only, or XLSX export too?
- ~~Device lookup by IP only, or also sysName/nickName?~~ NBI has only `device(ip)`; name lookup = client-side filter over `devices`.
- ~~OAuth token response shape~~ verified (see §4 "Verified in the lab").
- Which XIQ-SE capabilities each NBI area needs (which role sees workflows, end systems, policy) — document a minimal read-only role for consultants.
- **Alarms / events:** the NBI (26.02) has **no** alarm or event-log query. Options for the "verify reported alarms" use case:
  (a) device state from `devices` (`status`, `up/down`, `sysUpTime` → recent reboot) plus `siteTree` health metrics — available now;
  (b) a companion workflow that reads alarms (feasibility: can a workflow script query the alarm list?);
  (c) another XIQ-SE API, if one exposes alarms — to investigate.
