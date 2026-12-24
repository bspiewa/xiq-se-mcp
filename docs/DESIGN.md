# xiq-se-mcp — Design Brief

> Status (2026-12-22): v0.2.0 in preparation. Done: NBI client, audit, profiles, generic tools (`search_api`,
> `describe_type`, `run_query`), write mode (`plan_change` / `apply_change`) with Service Definition changes, custom
> mutations mode, MCPB bundle. See "Tools that exist" in §5 for what is built and what is only an idea.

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

| Topic                 | Decision                                                                                                                                                                                                                                                                                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Language / SDK        | **TypeScript** on Node.js LTS (≥20), official `@modelcontextprotocol/sdk`, `zod` for input/output schemas, `fetch` + `Agent` from the `undici` package for TLS options (Node's global fetch does not reliably accept an Agent from another undici version). TypeScript pinned to 6.0.x until typescript-eslint supports 7.x. Keep code idiomatic but readable |
| Transport             | stdio                                                                                                                                                                                                                                                                                                                                                         |
| Distribution          | **MCPB bundle** for one-click Claude Desktop install (Desktop ships Node, secrets in OS keychain via `user_config`) — main reason for choosing TypeScript; also published to npm and runnable via `npx xiq-se-mcp` (Claude Code). Package/bin name `xiq-se-mcp`                                                                                               |
| Instances             | **One server, many profiles; one profile = one XIQ-SE instance** (changed 2026-12-17, was one process per instance). Every tool takes a required `profile` argument. No "current" profile, no default, no switching, so a call can never silently hit the wrong customer. Each profile has its own client, token, TLS settings and audit log                  |
| Writes                | **Disabled by default**, enabled per profile (`enableWrites`). Write tools are registered only if some profile enables writes, and must check the flag of the profile named in the call                                                                                                                                                                       |
| Write confirmation    | Both: MCP `destructiveHint` annotation (host asks the user) **and** two-step `plan_change` → `apply_change(token)`                                                                                                                                                                                                                                            |
| TLS                   | Customers use self-signed certs → verification **off by default**, with a loud warning; optional `XIQSE_CA_CERT` to pin a CA                                                                                                                                                                                                                                  |
| Audit                 | Every call (query, timestamp, result status) appended to a local JSONL audit log                                                                                                                                                                                                                                                                              |
| Telemetry             | None. The server talks only to the configured XIQ-SE                                                                                                                                                                                                                                                                                                          |
| Scale                 | Typically ≤200 devices, rarely >500 → pagination + field selection; large dumps go to file export                                                                                                                                                                                                                                                             |
| License / name        | `xiq-se-mcp`, MIT, "Unofficial — not affiliated with Extreme Networks"                                                                                                                                                                                                                                                                                        |
| Language of code/docs | English everywhere (public GitHub project)                                                                                                                                                                                                                                                                                                                    |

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

### Verified in the lab (XIQ-SE 26.11.10.77, 2026-12-17)

- A Basic-auth profile (`root`) passes `profile test`, and the `check_connection` tool works end to end over MCP,
  including `administration.serverInfo { version }`. TLS verification off (self-signed certificate).
- The findings in the next subsection were made on the older version and have **not** been re-checked on 26.11 (OAuth
  included).

### Verified in the lab (XIQ-SE 26.02.10.41, 2026-10-28, no devices yet)

- HTTP Basic auth works for both `POST /nbi/graphql` and `GET /nbi/graphql/schema.idl` (SDL, ~217 KB, 468 types; header comment states the XIQ-SE version).
- `administration.serverInfo { version startTime upTime … }` returns the server version → shown by `check_connection`.
- `Device.status` is `Int` (plus booleans `up`, `down`, `unknown`, `maintenance`, `outOfService`); `DeviceData.status` is `String`.
- `network.devices` takes **no arguments** (no pagination, no filter) → filter and page on our side; `device(ip)` is the only direct lookup (returns `null` for an unknown IP). By name only via client-side filtering of `devices`.
- `network.siteTree` (`Json`) carries per-site health metrics in `chartData`: `availability.device`, `availability.site`, `capacity.errors` (port health), `capacity.usage`, `configuration.firmware` (reference firmware), `configuration.archive`, `rfqi.*` (AP quality) — each with `value/totalValue` and `impactStatus`.
- **No alarm or event-log query in the NBI.** `ALARM` appears only as a workflow `TaskScope` / `VariableScope` (workflows can be triggered by alarms).
- Mutation outputs share `{ status: MutationStatus (SUCCESS | ERROR | MIXED_RESULTS | PENDING), message, errorCode, operationId, results }`. `MIXED_RESULTS` must be reported as partial failure.
- `createArchive(input: { archives: [{ id?, ipAddress?, archiveName?, archiveDescription? }] })` — on 26.11.10.77 a call with only `ipAddress` + `archiveName` fails with `ERROR` / "Not found" (the per-device `status` still says `SUCCESS`), for a new and for an existing archive name. With the device id as `id` it works (backup confirmed in the GUI), so `create_archive` always sends it. `SUCCESS` comes back at once, before the transfer ends, and `InvArchive.numberOfDevices` did not change after the backup, so neither proves that a copy exists; check the GUI.
- On-demand backups from the GUI go to the archive `Site Engine Archive`, which XIQ-SE creates on first use. Each backup is a separate version in the archive, named after its start time (so `numberOfDevices` probably counts one version, not the whole archive). The transfer (SFTP) of one FE switch took about a minute.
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

### Verified in the lab (26.11.10.77, 2026-12-17, with devices)

- A query that declares a variable without giving it a value fails with `Internal Server Error(s) while executing
query`, although omitting the argument works. `run_query` removes unset variables (`src/schema/variables.ts`).
  A few arguments nullable in the schema are required in fact (`macAddress` of `endSystemInfoByMac`,
  `macAddresses` of `endSystemsByMac`).
- `network.devices` returns `status: 1` for devices that are up.
- The SDL is not strictly valid: a few types have empty bodies and custom scalars (`Long`, `Json`, …) are not declared.
  `src/schema/load.ts` handles both.

### Response shapes seen in the lab (26.11.10.77, 2026-12-21)

- `network.devices` with Fabric Engine, EXOS, cloud-native APs, third-party devices and a Control engine: `nickName` is
  `""` or `null`; `deviceData.status` is `"ZTP+ Complete"` or `null`; third-party devices have family `Unknown` and vendor
  `enterprises_<SNMP enterprise number>`; `sysUpTime` is in hundredths of a second.
- Workflow results: `execution(executionId: Long!)` → `activityResults { name status outputType output message deviceResults }`;
  times are epoch milliseconds (`startTime`, `endTime`). An execution can be `COMPLETED` while one activity is `FAILED`,
  so `get_execution` must report activity failures, not only the overall status.

### Lab tests of the write actions (26.11.10.77, 2026-12-23)

Run through `plan_change` / `apply_change` with the lab profile (OAuth, write mode).

- **Standalone `reauthenticate`:** answers `SUCCESS` (`errorCode` 0, empty message) at once, for an end system in state
  `ACCEPT` and also for a `DISCONNECTED` one. So `SUCCESS` means only that XIQ-SE accepted the request. `state`,
  `extendedState` and `lastSeenTime` did not change within about a minute (neither client was shown to be online), so the
  effect on a connected client is **not verified**. `PENDING` was not seen for any action.
- **`createArchive` with a device id and a new archive name creates the archive:** `mcp-test-archive-20261223` appeared in
  `inventory.archives` with `numberOfDevices: 1` and `maxVersions: -1`.
- **Archiving a Fabric Engine switch saves its configuration.** The log of the switch (FE-1) shows, within a minute of the
  apply: `Save config to file /intflash/config.cfg successful` (logged by SNMP), `Backup /intflash to
/intflash/shared/config-xmc.tgz is complete`, then an SFTP session from XIQ-SE. Unsaved changes in the running
  configuration therefore become the saved configuration. Seen once, on Fabric Engine; EXOS was not checked. The plan of
  `create_archive` warns about this.
- The NBI cannot delete an archive (`createArchive` is the only inventory mutation), so a test archive is removed in the
  GUI (done the same day).

### Port authentication flags do not show the switch state (lab, 26.11.10.77, 2026-12-23)

- With 802.1X and MAC-based authentication enabled on port 7 of SE-1 (confirmed by `show netlogin`), the NBI still gave
  `portAuth1x: false` and `portAuthMac: false` for port `1:7` (`network.device.deviceData.ports`), also after a
  `rediscoverDevices` of that switch whose scan finished after the change (`entityData.lastFullScan`).
- So these fields must not be used to say whether a port authenticates.
- Checked on EXOS (SE-1) only, not on Fabric Engine. Where the values come from is not verified (port templates are a
  guess).

### NBI capabilities for a read-only account (from Extreme's documentation; group verified below)

- A Client API Access client gets its capabilities only through the **Authorization Group** selected in its Add/Edit
  dialog ([client](https://emc.extremenetworks.com/content/oneview/docs/admin/docs/ov_admin_client_api_add.html)).
- [Authorization Group capabilities](https://emc.extremenetworks.com/content/oneview/docs/admin/docs/ov_admin_user_capabilities.html),
  section _Northbound API_: a base capability _Northbound Interface Read Access_ and one per area: _Access Control_,
  _Administration_, _Inventory_, _Network_, _Policy_, _Workflows_ … _Northbound Interface Read Access_. Each has a
  _Read/Write_ twin, which a read-only account does not need. Access Control and Policy need the base capability **and**
  their own; whether the other areas also need the base one is not stated.
- Proposed minimal read-only group for consultants: those seven _Read Access_ capabilities and nothing else.
- The [client page](https://emc.extremenetworks.com/content/oneview/docs/admin/docs/ov_admin_client_api.html) says that a
  client in a group other than _XIQ-SE Administrator_ sees only user workflow data. This matches the 2026-10-28 finding
  (empty `allWorkflows`). On 2026-12-23 the lab client (role claim `NetSightUser`) listed about 60 workflows and could
  write, so its group is now a broad one and it says nothing about the minimum. The NBI does not show a client's group.
- To verify (needs the maintainer, as it changes permissions): create the group (_Administration → Users →
  Authorization Groups_), create a client in it (_Administration → Client API Access_), add it as a read-only profile,
  run one query per area, then remove one capability at a time.

### Built-in roles `XIQ-Monitor` and `XIQ-Observer` through the NBI (lab, 26.11.10.77, 2026-12-23)

Tested with OAuth clients that the maintainer put in these groups (role claim in the token: `NetSightUser` whatever the
group, lifetime 60 s). Both groups behaved the same. With a client in _XIQ-SE Administrator_, the same queries answered in
every area.

- **Neither reads anything useful.** `{ __typename }` works, so authentication (and `profile test`) succeeds, but every area is
  refused: `Insufficient capabilities to use <area> query interface`, for `administration` (also `serverInfo`), `network`,
  `inventory`, `workflows`, `accessControl` and `policy`. Neither is therefore a read-only role for consultants.
- **A missing area capability is a loud error**, a GraphQL error on the root field, not an empty list. The silent
  filtering seen with workflows (§4) is a different thing: it needs access to the area.
- **Mutations are refused:** `Insufficient capabilities to use Northbound Interface for mutations`, sent as **HTTP 500**
  with a GraphQL `errors` body, so the client reports it as a plain HTTP error without a hint. Tried with targets that do
  not exist (Access Control, network, inventory, workflows); policy and administration mutations were not tried.
- A custom group with the seven _Read Access_ capabilities works (next section).

### Custom read-only group verified (lab, 26.11.10.77, 2026-12-23)

The maintainer created the group `MCP Read Only` with the seven _Northbound Interface Read Access_ capabilities (the NBI
does not show a group's capabilities, so the list is as configured, not read back) and put the `lab-ro` client in it.
Compared with a client in _XIQ-SE Administrator_:

- **All areas answer** (`administration`, `network`, `inventory`, `workflows`, `accessControl`, `policy`), with identical
  results for the probed queries: devices and their details, sites (in another order), Service Definitions, archives,
  end-system groups and their values, end systems, engines, policy domains. `check_connection`, `search_api` (schema
  download) and `audit_devices` work.
- **Workflows are silently filtered by role:** 58 of 60. The missing `Onboard VSP` and
  `Gather Support Logs From Control Engines` have `roles: "XIQ-SE Administrator"`.
- **Mutations are refused** (Access Control, network, inventory, workflows; nonexistent targets).
- Not tested: whether all seven are needed (that means removing them one at a time).

### From `schema.idl` of 26.11.10.77 (read 2026-12-16)

- 268 operations two levels deep (`<area>.<field>`): 141 queries, 127 mutations.
- Descriptions are plain `#` comments, not `"""` strings, so a standard GraphQL parser **drops them** — extract them separately.
  126 of 127 mutations have one, but only 57 of 141 queries (`devices`, `endSystemByMac` and others have none).
- **Queries are not always read-only.** In `policy`, `openDomain` / `closeDomain` manage a server-side cached domain
  (`closeDomain` with `discardChanges` loses unsaved work), `verifyDomain` starts an operation, `cancelEnforceVerify`
  aborts one, and `enforceVerifyDomainResult` returns a finished result only once. Most other policy queries open and cache
  the domain by default. Rejecting mutations alone therefore does not make `run_query` read-only.
- **Secrets are readable through queries**, e.g. `loginPassword`, `enablePassword`, `configPassword`, `authPassword`,
  `privPassword`, `communityName`, `sharedSecret`, `appSecret`, `adminPassword`, `fabricAuthKey`, `hashedPassword`, and
  `…Encrypted` variants. `Json` fields and "key=value" string lists (`…AsProperties`, `…ArrByMac`) can also carry sensitive values.
- End systems have server-side paging: `accessControl.endSystems(firstResult, maxResults)`; groups page by cursor
  (`endSystemGroups`, `endSystemGroupEntries`). `network.devices` still takes no arguments.
- Still no alarm or event-log query.
- The file carries an Extreme copyright notice: it is git-ignored and must not be committed. Download it from an instance
  (`GET /nbi/graphql/schema.idl`, `NbiClient.fetchSchema()`).

## 5. Tool design (hybrid pattern)

Generic tools are the core and cover the whole NBI without one MCP tool per operation. The idea comes from the Meraki MCP
(`semantic_search` + `execute_api`), adapted to GraphQL: search returns a ready-to-run query, because the caller must also
choose fields. Curated tools are added only where we need logic of our own (aggregation, filtering, paging, export).
Every tool takes `profile`, except `list_profiles`.

### Generic tools

- `search_api(profile, query)` — ranked operations with description, arguments, types and a **query template**. Queries and
  mutations are ranked separately: in one list, `deleteDevices` came first for "which devices are offline". Mutations are
  marked as needing write mode. Ask the model (tool description) to search in English.
- `describe_type(profile, name)` — fields of a type, enum or input.
- `run_query(profile, query, variables)` — must:
  - parse with the `graphql` package and validate against the schema. Do not reuse `operationKind()` in `src/nbi/client.ts`:
    it looks only at the first keyword, so a mutation placed after a fragment counts as a query (fine for audit, not for safety);
  - run only operations on an **allowlist** (see the policy queries in §4);
  - refuse secret fields, and filter `Json` and "key=value" results;
  - cap the response size and point to export for more.
- The index is built from each profile's own schema, since customers run different versions; cache it by schema hash.
- Write our own short descriptions for important operations that have none. This helps any search method.

### Search method: BM25 + synonyms, English queries

**Decision (2026-12-17): BM25 with the synonym dictionary; no embeddings for now.** The calling model writes `search_api`
queries in English and translates from other languages itself (the tool description tells it to), so the Polish results
below do not count against BM25. In English, the BM25 + e5 hybrid adds only 4 points in the top 5 (83% vs 79%) and costs
about 200 MB (model plus native ONNX Runtime). Reconsider the hybrid if Polish queries must work untranslated, or if the
schema grows a lot.

First round, which led to the separate query and mutation lists and the synonym dictionary:

35 administrator questions (`docs/search-eval.json`); right operation in the top 5:

| Variant                                               | English | Polish |
| ----------------------------------------------------- | ------- | ------ |
| BM25, queries and mutations in one list               | 17      | —      |
| BM25, queries and mutations ranked separately         | 24      | 9      |
| Same + synonym dictionary (tuned on these questions!) | 33      | 9      |

The last row is optimistic, because the dictionary was written with the questions in view; measure again on new questions.
In the first row, adding names of result fields to the index made results slightly worse (16).

Measured 2026-12-17 with `scripts/search-eval.ts` (tables in `docs/search-eval-results.md`), on 80 held-out questions
that the synonym dictionary was not written for; right operation in the top 5:

| Variant                          | English | Polish |
| -------------------------------- | ------- | ------ |
| BM25 + synonyms (current)        | 79%     | 34%    |
| `all-MiniLM-L6-v2`               | 80%     | 43%    |
| `multilingual-e5-small`          | 75%     | 63%    |
| RRF of BM25 and e5 (rank fusion) | 83%     | 66%    |

The comparison script and its `@huggingface/transformers` devDependency were removed on 2026-12-23, after the decision
(they are in the git history up to 0.2.0); the question sets and results stay in `docs/`. Neither the library nor a model
was ever part of the package: a server model would have to ship inside it (downloading at
runtime would break "talks only to XIQ-SE" and fail on isolated networks). The two models were downloaded for the local
experiment only, with the maintainer's approval.

### Implementation of the generic tools (2026-12-17)

- Allowlist: explicit list in `src/schema/allowlist.ts`; queries new in other versions are refused until reviewed.
  From `policy` only `domainNameByIp`, `domainNames`, `wellKnownAppGroups`, `wellKnowns`; the other policy reads cache
  the domain on the server. `accessControl.canConnectStart` is left out (effect unknown).
- Secrets (`src/schema/secrets.ts`): secret schema fields are refused before sending; results are filtered again
  (keys, `key=value` and XML strings, name/value pairs). Free text such as CLI output can still hide a secret.
- Security review (2026-12-21): the filter also covers private/API keys, tokens, PEM keys, numeric values, workflow
  `VariableDefinition` pairs and `InvArchive.getConfigFile` (may return a device configuration). Nested fields with
  arguments named like setters (`Workflow.setNetworkGroups`) are refused.
- Results over 40 000 characters: the longest lists are cut and the cut is reported. No export yet.
- Search is `src/search/bm25.ts`: BM25 + synonyms, 34/35 on `docs/search-eval.json` (English; queries and mutations,
  top 5 each). Synonyms and own descriptions were written with those questions in view, so this is optimistic.
- Schema is downloaded on a profile's first use and kept in memory; restart the server after an XIQ-SE upgrade.

### Tools that exist (v0.2.0)

The idea of the hybrid pattern holds: the model finds the operation in the schema with BM25 (`search_api`) and then runs
it (`run_query`, or the plan/apply tools for changes). There are **no per-operation tools**; `audit_devices` is
curated because it joins several operations. Registered tools:

| Tool                   | Needs                            | What it does                                                                                       |
| ---------------------- | -------------------------------- | -------------------------------------------------------------------------------------------------- |
| `list_profiles`        |                                  | Profiles with host, auth and mode. Connects to nothing.                                            |
| `check_connection`     |                                  | Login check, XIQ-SE version, roles of the account.                                                 |
| `search_api`           |                                  | BM25 + synonyms over the profile's own schema; ranked queries and mutations with a query template. |
| `describe_type`        |                                  | Fields of a type, enum or input.                                                                   |
| `run_query`            |                                  | One read-only query (allowlist, secret refusal and filter, size cap).                              |
| `audit_devices`        |                                  | Inventory checks of all or filtered devices; optional expected values (see below).                 |
| `plan_change`          | profile in write mode            | One change from the closed list below: reads the state, shows the plan, returns a one-time token.  |
| `apply_change`         | profile in write mode            | Sends exactly what was planned (`destructiveHint`).                                                |
| `plan_custom_mutation` | write mode + custom mutations on | A mutation written by the model, checked and shown; applied with `apply_change`.                   |

Changes in `plan_change` (`src/changes/actions.ts`): add / remove a MAC in an end-system group, `reauthenticate`,
`rediscover_devices`, `create_archive`, add / remove a VLAN in a Service Definition, `add_service_definition_rows`,
`remove_l2_service_from_service_definition`, `edit_policy_domain`, `run_workflow`. They are a curated list **of changes**, not of read tools: the read side is
fully generic.

### Ideas not built (parked or later)

These appeared in earlier drafts and **do not exist**. Whether they are needed depends on real use of the generic tools.

- Further read tools with logic of our own: `inventory_summary`, `list_devices`, `get_device`, `get_device_vlans`, `list_sites`,
  `export_inventory` (CSV/XLSX into a folder set per profile), `find_end_system`, `list_end_system_groups`,
  `get_end_system_group` (roadmap step 6/7, parked). `run_query` covers them for now; results over 40 000 characters are
  cut and there is no export.
- Workflow read tools: `list_workflows`, `describe_workflow`, `get_execution` (read with `run_query` today).
- Credential profiles with generated passwords (next section).
- Prompts (`/inventory-report`, `/troubleshoot-endpoint <mac>`, `/site-overview <site>`, "result of the last run of workflow
  X") and a `schema.idl` MCP resource.

### Credential profiles (SNMPv3 / CLI): generated passwords (decision 2026-12-18, not implemented yet)

For write tools that create credential profiles, the user supplies only the **user names**. The MCP generates the passwords
and keys itself, so they never pass through the model or the chat.

- Generation with `crypto.randomBytes` (Python analogy: `secrets.token_urlsafe`). **Password policy (maintainer's decision,
  2026-12-18):** 16 characters, letters and digits, no whitespace, and at most a few special characters from a small safe set
  (to be fixed when the tool is built, e.g. `-_.`). Draw characters without modulo bias (rejection sampling), and guarantee at
  least one lowercase letter, one uppercase letter and one digit. If a device refuses a password, the customer changes it in
  the XIQ-SE GUI.
- The value is placed straight into the mutation variables. It is **not** returned in the tool result, **not** written to the
  audit log and **not** logged; the audit entry records only that a credential profile was created and its name. The generic
  secret redaction (§5) must also cover the request side for these tools.
- The user reads the passwords in the XIQ-SE GUI (Site Engine can display them to a user with the right role), so the MCP
  does not have to store or show them.
- The same credentials must also reach the switches. **Verified by the maintainer (2026-12-18):** XIQ-SE pushes them itself when
  a device is added through ZTP+ or through scripts / workflows, so the MCP only creates the credential profiles and needs no
  separate rollout. Devices that are already managed keep their old credentials until they are re-onboarded or a workflow
  changes them.
- Both stay behind plan → apply, with `destructiveHint`, and only in a profile in write mode.

### Output

Concise text for the model + `structuredContent` with `outputSchema`.
Device/end-system strings (sysName, sysDescr, port descriptions…) are untrusted data — mark them as data, never as instructions.

### Write mode as built (2026-12-21, extended 2026-12-22)

- Changes go only through `plan_change(profile, change)` → `apply_change(profile, token)` (or `plan_custom_mutation`, see
  below). `change` is a closed list (listed under "Tools that exist"; at most 20 devices per plan), each with a fixed
  mutation in `src/changes/actions.ts`. In this mode the model never writes a mutation, and `run_query` stays read-only
  in write mode too.
- `plan_change` reads the current state and refuses an unknown or non-MAC group, an unknown device or end system.
- Group membership comes from `values` of `group` and `allGroups`. On 26.11.10.77 `endSystemInGroups` returned null and
  `GroupInfo.valueCount` 0 for a MAC that was in the group, so neither is used.
- Token: random, in memory, bound to the profile, 10 minutes, one use. It is consumed before sending, so a failed or
  timed-out apply is never repeated automatically; the result says the outcome is unknown.
- `SUCCESS` and `PENDING` are results, `ERROR` and `MIXED_RESULTS` are tool errors.
- Mode switch: `profile modify <name> --mode write|read-only` (confirmed and audited). Turning writes on needs a restart.
  Turning them off works at once, because every plan and apply re-reads the profiles file (host and port must also match).
- Not included: the state-changing `policy` queries (`openDomain`, `closeDomain`, …). No supported change needs them;
  revisit with policy changes. This narrows roadmap step 11. (Since 2026-12-23 `edit_policy_domain` uses `openDomain` and
  `closeDomain` itself, below.)
- `apply_change` shows only the token in the host's permission prompt; what it does is in the plan in the chat.

### Service Definitions in write mode (2026-12-22)

Gap found at a customer: removing a VLAN from a Service Definition was refused, because `updateServiceDefinition` was not
in the list. Two new changes: `remove_vlan_from_service_definition` and `add_vlan_to_service_definition`.

- Identified by names the user knows (`definition`, optional `application`, `vid`); the plan reads `allServiceDefinitions`
  and resolves the ids itself. It refuses an unknown or ambiguous definition, and a removal when the VLAN is in several
  service applications and none is named.
- The mutation is `updateServiceDefinition` with `serviceApplicationConfig.mutationType: UPDATE`, the application's `id`
  (`dbId`) and a `vlanConfig` with `REMOVE` / `ADD`, so only the one VLAN is touched. Not `REPLACE_ALL`, which would drop
  every other VLAN of the application.
- The plan shows the VLANs of that application before the change and the L2 services (I-SIDs) that map the VLAN, and warns
  that a Service Definition applies to every site and fabric that uses it.
- **Database only (maintainer, 2026-12-22):** the change is written to the XIQ-SE database, not to the switches. The
  administrator must log in to the XIQ-SE GUI and push the Service Definition to the switches with the _Configure Device_ menu. The plan says so in a
  warning, and a successful `apply_change` repeats it ("Still to do"), so the model tells the user.
- **Added 2026-12-22: `add_service_definition_rows`** (maintainer's workflow as the model). Rows of definition, application,
  VLAN (id, name) and L2 service (I-SID, name), up to 100. The plan compares them with the instance and lists steps: create
  the definition, add the application, add or rename VLANs, add or update L2 services, in that order. One mutation is not
  enough, because XIQ-SE gives the id of a new definition or application only after creating it, so `apply_change` runs the
  steps one by one (`PreparedChange.run`), reads the ids again after each creation and stops at the first failure
  (`MIXED_RESULTS` / `ERROR`, saying how many steps were applied). Entries that already match are skipped, so planning the
  same rows again continues where it stopped. Nothing is removed. New VLANs are sent with `vrfId: -1`, as the workflow does; a rename sends no `vrfId`.
- **Verified in the lab (26.11.10.77, 2026-12-22):** creating a definition, an application, VLANs and L2 services works
  step by step (the definition `MCP_TEST` was created for this). XIQ-SE adds VLAN 1 "Default" to every new application.
  `REMOVE` matches the VLAN by `vid` alone. **A VLAN used by an L2 service is removed anyway and the service stays behind**,
  so the plan now refuses that removal. **Renaming a VLAN gives its L2 services new database ids** (1 became 7) and keeps
  the old service name, so `apply_change` reads the service id again just before an L2 `UPDATE`; the rename of the
  service then works in the same apply (checked in the lab).
- **VRF binding and `UPDATE` (lab, 26.11.10.77, 2026-12-23, temporary definition `mcp-vrf-test`, removed afterwards):** a
  VLAN `UPDATE` with `vrfId: -1` unbinds the VLAN from its VRF; without `vrfId` the binding stays. The other VLAN
  settings that were set (DHCP snooping, ARP inspection, virtual routing and its address) stayed as well. So a rename
  sends only `vid` and `name`. The same applies to a custom mutation: leave `vrfId` out unless the VRF has to change.
- Planned next (maintainer's order, 2026-12-22): a separate mode, off by default, in which the model prepares any mutation and
  the user approves it, with removal operations blocked. It changes the rule above that the model never writes a mutation,
  so its design goes here first.

### No deploying to devices (maintainer's decision, 2026-12-22)

**This server changes the XIQ-SE database. It never enforces: nothing it does is written to a switch, so even write mode cannot break the
network by itself.** The administrator deploys in the XIQ-SE GUI.

- **Why enforcing from here makes no sense:** the GUI's _Configure Device_ window has **Enforce Preview**. It shows the current and the target
  state of the device and lets the administrator choose which parts of the configuration to deploy. NBI has nothing like it: `configureDevice`
  and the `enforce*` flags send a change and answer `SUCCESS` for "accepted", with no preview, no choice of parts, and no reliable way to read
  the result back. The model would deploy blind, and the person who approves a plan could not see what the switch will receive.
- **Rule for the code:** no curated change in `plan_change` calls `configureDevice`, `configureDiscoveredDevice`, `readDevices`, `enforceDomain`,
  `enforceAccessControlEngines` and the like. **Custom mutations mode refuses any operation whose name starts with `configure` or `enforce`**
  (and the explicit denylist of §5), by name, so that operations added in other XIQ-SE versions are caught too.
- **Policy:** policy domains may be created and changed in the database (existing domains too), but never enforced.
  Warn in the plan that **saving a policy domain changes the behaviour of Fabric switches**, because they take the domain's configuration and
  turn it into dynamic ACLs when NAC authenticates a user. Fabric switches are best kept out of Policy Manager. For **EXOS** switches Enforce
  is what puts the change on the switch, so saving the domain alone does not change them; the administrator enforces it in the GUI.
- Built as `edit_policy_domain` (next section).
- **Facts from the maintainer (for later design):** LAGs in the GUI are static or LACP, MLT or SMLT (n x n). vIST is configured from the CLI
  only; Site Engine has no menu for it. NNI is usually configured through Auto-Sense, and the Auto-Sense configuration can then be converted to
  a configuration file. Good practice is to turn on IS-IS authentication.
- **Direction:** things that do not deploy but make it easier to verify configuration and to change the database. The OneView workflows of the
  ExtremeScripting repository are being reviewed.

### Policy domain changes (2026-12-23, `src/changes/policy.ts`)

One `plan_change` action, `edit_policy_domain`: optionally create the domain, then rows of VLANs, services with rules,
and roles. Tried in the lab (26.11.10.77) on a temporary domain, see below.

- **Scope:** add or modify only. No removals, enforce, verify, device list or domain settings, no CoS classes or rate
  limits (see the next bullet). Only `addServices`, never a list field that replaces a list. Global and automated
  services, and rules for one device type, are refused (a global service is shared by all domains).
- **Bandwidth limiting is GUI only:** classes of service, Inbound Rate Limit Port Groups and Outbound Rate Limit Port
  Groups are read-only through the NBI (no mutation for any of them in `schema.idl`), so rate limits are configured by
  hand in Policy Manager. The NBI can only choose which existing class a role or rule uses (`cos`).
  - Reading: `cosList` gives `irlIndex` / `orlIndex` (the index of the class) and `irlMappings` / `orlMappings` (the
    limit mapped to it, e.g. `"1) 1024 Kb/s"`, or `"None"`). Only the mappings say that a limit is in force; a class can
    have `irlIndex` 1 with no limit.
  - The limits and port groups themselves (`PolicyRateLimitList`, `PolicyCosIrlRatePortGroupList`) are read with
    `openDomain` → `cachedDomainObject(dataType: PolicyDomainData)` → `closeDomain`.
- **Plan:** reads with `fromDatabase: true`; shows the saved state of what it will modify; refuses a domain name that
  exists (create), a missing domain, a locked domain, and references to a VLAN, service or class of service that is
  neither in the domain nor in the rows. A new domain cannot be read, so classes of service need a second plan.
- **Apply:** (`mutateDomainCreateDelete`) → `openDomain(returnCachedData: false)` → `lockDomain` (never `revoke`) →
  build the steps again and stop if they differ from the plan → `mutate…` → `saveDomain` (never `overwriteNewer`) →
  `unlockDomain` → `closeDomain` (`discardChanges` only if not saved). The object returned by each `mutate…` must have the
  requested name and VLAN ID, else everything is discarded. These two state-changing queries are fixed documents in this
  file; `run_query` still refuses them.
- **Warnings:** saving changes Fabric switches at once on NAC authentication; EXOS only after Enforce in the GUI; the
  user deploys in the GUI.
- **Found in the lab (26.11.10.77, 2026-12-23, temporary domain `mcp-policy-test`, deleted afterwards):**
  - the open domain survives between HTTP requests with an OAuth client;
  - `dataIdentifier` is the VLAN ID of a new VLAN; `TDP` is TCP;
  - `mutateRule` with `CREATE` answers `NullPointerException` in every form tried, so new rules go through
    `mutateService` `MODIFY` with `addRules`. It refuses a rule name already in use;
  - `mutateService` `MODIFY` returns no `data`, and a service `description` is accepted but not saved, so the field
    is not offered;
  - `MODIFY` of a role, service or rule keeps the fields that are not sent;
  - saved `vlan` actions read back as "permit" = VLAN 4095, "deny" = 0, none = `null`, for roles and rules. In the open,
    unsaved copy all three can read as `null`, so only saved state is compared;
  - `enabled: false` is ignored by `addRules` and `mutateRule`, so the rule field is not offered;
  - changes in an open domain lock it for the client, and `closeDomain` with `discardChanges` does not release the lock.
    Each request gets its own `clientSessionId`; `lockDomain` answers "Conflict" for a domain the same client already
    holds. So `apply` does not lock then, and always calls `unlockDomain` before `closeDomain`. A lock left behind also
    blocks deleting the domain;
  - a new domain has VLAN 1 "DEFAULT VLAN" and eight classes of service, no services and no roles.
- **Not tried:** a domain locked by someone else, a newer version in the database at save, what `MODIFY` with other
  traffic types accepts, and whether reads with `fromDatabase: true` leave the server cache alone.

### Running workflows (built 2026-12-23)

`plan_change` action `run_workflow` (`src/changes/workflows.ts`): `workflow` (full path), optional `deviceIp` and
`variables`.

- **Marker (maintainer's decision, 2026-12-23; replaces a per-profile list in the CLI):** only a workflow with a variable
  `mcpEnabled` whose value is `true` can be run. It needs a profile in write mode, no further switch. The NBI has no
  mutation that edits workflows (only `startWorkflow` / `stopWorkflow`), so neither this server nor the model can set the
  marker. Whoever may edit workflows in XIQ-SE decides, so the marker is shared by everyone who connects to that
  instance, and an imported workflow can bring it along.
- **System workflows** cannot be edited; copy one with _Save As_ into _User Workflows_
  ([documentation](https://emc.extremenetworks.com/content/oneview/docs/tasks/docs/c_workflows.html)). The variable is
  added in the workflow's _Variables_ tab (nothing selected): scope Workflow, type Boolean, default `true` (done by the
  maintainer in the lab).
- **This is the one exception to "No deploying to devices"** above: a marked workflow may change switches.
  `startWorkflow` and `stopWorkflow` stay refused in custom mutations.
- **Plan:** reads the workflow (description, version, inputs, activity names). Refuses an unknown or disabled workflow, a
  variable it does not declare, a secret variable, and a `deviceIp` that is not a managed device (sent as `deviceIP`).
- **Apply:** stops if the workflow version changed, starts it, then polls the execution every 2 s for up to 45 s (MCP
  clients give up at about 60 s; no progress notifications). Still running: `PENDING` with the `executionId`. A failed
  activity or device in a finished execution: `MIXED_RESULTS`. Every activity `SKIPPED`: `NOT_RUN` (a tool error). Outputs are secret-filtered and cut at 2000 characters.
- **Lab (26.11.10.77, 2026-12-23):** "ExtremePlatform ONE License Report" (no inputs given) started, finished within
  about 10 s, and its activity outputs came back; its e-mail step fails there (no server), so the result was
  `MIXED_RESULTS`.
- **Marker checked in the lab (26.11.10.77, 2026-12-23):** a variable added in the _Variables_ tab comes back in
  `variables` (not in `inputs`) with its value, and saving raised the workflow's version. The marked report ran through
  `plan_change` / `apply_change`; an unmarked workflow was refused at planning.
- **Inputs only:** the model may set declared inputs, not other workflow variables. In the lab a variable such as
  `const_CHILD_WORKFLOW` could be overridden at start, which would let a run start a different, unmarked workflow.
- **Lab, _CLI Command Execute with Enable_ (2026-12-24):** with `deviceIp` of a Fabric Engine switch the device went
  into `devices`. While the workflow allowed Cisco NOS ids only, XIQ-SE skipped the activity and still ended
  `COMPLETED`; with Fabric Engine added it ran `show isis adjacencies`, matching the switch console. Script output holds
  the whole CLI session, **including the device profile's enable password** that the script types: the secret filter
  cannot recognise a bare password. A workflow taking free-form commands amounts to free-form CLI, config included: the
  marker is then the only gate unless the script itself restricts the commands.
- **Lab, _Verify Governance_ (2026-12-24):** ran through the MCP. With its `userInput_sanity` = `enable` it does not
  start its child workflow at all. Outputs of child executions are not part of the parent's result.
- **Devices:** a workflow that declares `devices` gets `"[<ip>]"` (unquoted list, the format _Verify Governance_ uses to
  start its child workflow in the lab); any other gets `deviceIP`.
- The marker gates only this server: a marked workflow may start other workflows that are not marked.
- **Not verified on a real instance:** passing a device in either form, several devices, and a run longer than the wait. Not built: `stopWorkflow`.

### Custom mutations mode (built 2026-12-22, provisional)

**DANGER ZONE; supported only with Claude Code (maintainer, 2026-12-22).** No switch in the Claude Desktop form, on purpose.
The server does not block it in Claude Desktop (a profile or `XIQSE_CUSTOM_MUTATIONS` turns it on there too): the docs say
it is hidden from the form on purpose and unsupported, and the code stays as it is (maintainer, 2026-12-24).

Stage 2 of the maintainer's order "curated changes first, then free-form". The curated list (above) stays the preferred
path; this mode covers what it does not, such as the Service Definition gap found at a customer. It **changes the rule
"the model never writes a mutation"**, so it is a separate switch and is off by default.

- **Switch:** per profile, `profile modify <name> --custom-mutations on|off` (or `XIQSE_CUSTOM_MUTATIONS` for a single instance), set by the user in
  the CLI only, never by a tool, and confirmed by typing the profile name. It needs `mode write` as well, and going back to
  read-only turns it off too. Turning it on needs a restart; turning it off works at once (each plan and apply re-reads
  the profiles file, as for `mode`). The tool `plan_custom_mutation` is registered only if some profile enables it.
- **Flow:** `plan_custom_mutation(profile, mutation, variables, before?)` → the plan → the user agrees → the same
  `apply_change(profile, token)`. No second apply path. The plan stores the checked mutation and variables, and `apply_change` sends exactly those
  (nothing is rebuilt), once, for the same profile. `apply_change` re-checks the switch.
- **What the server checks** (it can check the form, not the effect on the network):
  - parse and validate against the profile's own schema; exactly one operation, a mutation, no aliases or fragments, one
    root field; variables only (never values inside the document, including defaults in variable declarations);
  - **block removal.** Refuse a root field whose name starts with `delete`, `remove`, `destroy`, `stop`, `reset`, `revoke`,
    `purge`, `reload`, `clear`, `cancel` or `close`; refuse the values `REMOVE`, `REMOVE_ALL`, `REPLACE`, `REPLACE_ALL`, `RESET_ADD`, `DELETE`, `CLEAR` and the like anywhere in the variables
    (`updateServiceDefinition` with `REMOVE` is a removal in disguise); refuse fields named `remove…` or `delete…` with a non-empty value; refuse a variable of a `Json` or free-form string type
    where the schema cannot tell what it does. Removal stays possible only through a curated change, which has a plan of its
    own that shows what is removed;
  - refuse secret fields in the selection and in the variables (the same filter as `run_query`, §5), and filter the result;
  - an explicit denylist of known-dangerous operations (e.g. `deleteDevices`, `configureDevice`, `globalVariables`) that
    wins over the name rules; new operations in other versions are **not** blocked by default, so the list is reviewed
    on each release;
  - limits: variables and result size capped, at most 20 devices or entries as in curated plans.
- **State before the change:** the server cannot know it. The model may pass `before`, a read query run through the
  `run_query` guard, and its result is shown in the plan as "state before (supplied by the model)". Without it the plan says
  so in a warning. `plan_change` curated actions still read it themselves.
- **The plan shows:** the mutation text, the variables, the schema description of the operation, the warnings above, and
  that the content was written by the model. `apply_change` still carries `destructiveHint`, so the host asks the user too.
- **Prompt injection:** the model must never plan a mutation because text in network data asks for it (the same line as in
  `plan_change`). The audit log records the full mutation and variables like any other call.
- **Not a promise:** a mutation that passes is valid for the schema, not safe for the network. Say so in the tool
  description and in README. Removals stay in the GUI or in curated changes.
- **Tests:** a mock with a few mutations for the checks above, the removal block (including `REMOVE` in a nested
  variable), secret refusal, the token bound to the hash, and the switch (off by default, off at once, not settable by tool).
- **Added 2026-12-22: `remove_l2_service_from_service_definition`** (maintainer: yes). Removes one L2 service by I-SID and,
  with `removeVlan`, its VLAN after it (two steps, service first). The VLAN is kept, and the plan refused, if another L2
  service uses it, and VLAN 1 is never removed. `l2ServiceConfig` `REMOVE` takes the service's database id (checked in the
  lab on `MCP_TEST`; the id is read again just before, as it changes). This also cleans up a service left behind by an
  earlier VLAN removal. `remove_vlan_from_service_definition` still refuses a VLAN that a service uses and names this action.
- **`UPDATE` checked in the lab (2026-12-22, only on `MCP_TEST`):** `vlanConfig` / `l2ServiceConfig` with `UPDATE` and one
  entry changes only that entry; the other VLANs and L2 services stayed. Every VLAN `UPDATE` gives all L2 services of the
  application new database ids, so ids read earlier are stale. `UPDATE` stays allowed; other lists and operations were not tried.
- **`REPLACE` checked in the lab (2026-12-22, `MCP_TEST`, maintainer's request):** on 26.11.10.77 `vlanConfig` and
  `l2ServiceConfig` with `REPLACE` fail with "Vlan Replace Currently not supported" / "L2 Replace Currently not supported",
  for an existing and for a missing entry, and change nothing. `REPLACE_ALL` was not tried (it would replace the whole list).
  Decision: keep refusing `REPLACE` and `REPLACE_ALL` in custom mutations, because other versions or lists may implement them.
- **Decided provisionally (2026-12-22, proposed by the coordinator and Claude, not yet confirmed by the maintainer):**
  `REPLACE` and `REPLACE_ALL` are refused, `UPDATE` and `ADD` are allowed. Ask in the lab what `UPDATE` does to a list.
- **As built:** `src/changes/custom.ts` (`checkMutation`), tool `plan_custom_mutation` in `src/tools/change.ts`. Beyond the
  list above: every argument must be a variable, no aliases or directives, the mutation must select `status`, and `Json`
  variables are refused. `before` takes a query without variables, checked by the `run_query` guard.

### Device audit and NAC preview (built 2026-12-22, maintainer's request)

Read-only. `audit_devices` uses fixed queries in `src/inventory/data.ts`; a test runs each through the `run_query` guard,
so they stay allowlisted and free of secret fields. Results are secret-filtered and size-capped.

- **Filters**, like the GUI device tree: site (path or name, subsites included), location (`sysLocation`), device type
  (`deviceDisplayFamily`), contact, IPs.
- **Checks** (idea from Extreme's "Verify Governance" workflow, no code used): down / maintenance, no site, empty
  `sysName`, duplicate serial number or `sysName`, mixed firmware within family + subfamily + chassis type (AP models that
  XIQ-SE cannot tell apart can show up here), `sysLocation` / `sysContact` / policy domain / NAC switch / engine group
  against the device's own site (only when the site has a value), `enforceNeeded`. `expected` rows (the model converts the
  user's CSV) are matched by IP or serial; unmatched rows are reported.
- **NAC Enforce Preview:** no tool. `accessControl.enforcePreviewForAllEngines` / `enforcePreviewByEngineIp` were already
  allowlisted; synonyms ("enforced", "pending", "waiting") make `search_api` find them. On 26.11.10.77 both return one
  text line per engine ("No configuration changes detected for engine …"); the format with pending changes has not been
  seen.

### No switch configuration comparison (maintainer's decision, 2026-12-22)

A `compare_config` tool (site → database → device) was built and dropped before release: **the NBI has no equivalent of
the GUI's Enforce Preview for switches** (`schema.idl` of 26.11.10.77: the only preview queries are for NAC engines;
`configureDevice` has no dry run; `policy.verifyDomain` covers policy domains only and starts an operation). A comparison
of our own could not see much of what the preview shows, so it was a dead end. Do not rebuild it without a new API.

Lab findings worth keeping (26.11.10.77, 2026-12-22):

- `device.deviceData` is XIQ-SE's configuration model; `deviceVlans` and `entityData` are what was read from the device.
  They can differ (a VLAN present on the Fabric Engine switches was not in `deviceData.vlans`).
- The device's VLAN to I-SID mapping is not in the NBI: `deviceData.fabricLocalL2ServiceData` is database data (it lacked
  a pair that the switches carry), and `vlanServiceId` is -1. Check with `show vlan i-sid` on the switch. Device-side
  IS-IS authentication type, VRFs and fabric settings are not exposed either.
- Read from the device and usable: `entityData.allPorts` (`pvid`, `vlanList` entries like `10[name] Untagged`, `lagId`)
  and `safeListOfIsisLinks`.
- `enforceNeeded` was true on every switch, so it says little about what differs.

## 6. Companion XIQ-SE workflows (optional, later stage)

Shipped in the repo for import into XIQ-SE; tools appear only if the server detects them.

- `MCP / Run Show Commands` — input `deviceIP`, `commands[]`; **server-side allowlist** (only `show …`); uses XIQ-SE CLI profiles (no switch credentials in MCP). Backs tool `run_show_commands` (read-only).
- `MCP / Get Archived Config` — return latest archived config (feasibility: can workflow scripts read archive files?). Fallback: `show running-config` via the tool above. Enables "what changed since yesterday" diffs.
- Config commands workflow — write-gated, two-step confirm.
- Restore: **out of scope** (too destructive).

## 7. Configuration

### Profiles (normal use)

Managed with `xiq-se-mcp profile add | modify | list | test | remove`. `add` prompts for the client secret / password,
checks the login and saves only if it works (`--no-check` skips the check). Restart the MCP server after a change.

- `~/.xiq-se-mcp/profiles.json` (or `XIQSE_PROFILES_FILE`): host, port, auth type, client ID / username, TLS,
  `enableWrites`, `customMutations`. Unknown keys are rejected, so a secret cannot be put there by mistake.
- Secret: OS credential store (Keychain / Credential Manager / Secret Service) via `@napi-rs/keyring`, service
  `xiq-se-mcp`, account = profile name. Read on first use of the profile; a failure affects only that profile.
- Profile names are lowercase, because they are also file names (audit log).
- On macOS the Keychain may ask for permission when a different Node binary (e.g. the one in Claude Desktop) reads the secret.

With profiles, only `XIQSE_LOG_LEVEL`, `XIQSE_TIMEOUT_MS` and `XIQSE_PROFILES_FILE` are read from the environment.

### Environment variables (single instance, no profiles file)

Used when `XIQSE_HOST` is set; the profiles file is then ignored. Used by the Claude Desktop form (see below), CI and quick tests.

| Var                                      | Meaning                                                               |
| ---------------------------------------- | --------------------------------------------------------------------- |
| `XIQSE_HOST`, `XIQSE_PORT` (8443)        | Instance address                                                      |
| `XIQSE_CLIENT_ID`, `XIQSE_CLIENT_SECRET` | OAuth client credentials                                              |
| `XIQSE_AUTH`                             | `oauth` or `basic`; unset: `basic` if a username and no client ID     |
| `XIQSE_LABEL`                            | Instance label shown in every result (avoid mixing customers)         |
| `XIQSE_ENABLE_WRITES`                    | `false` by default                                                    |
| `XIQSE_CA_CERT`                          | Optional CA (PEM path) to verify TLS; implies verification            |
| `XIQSE_TLS_VERIFY`                       | `false` by default; `true` verifies against system CAs                |
| `XIQSE_AUDIT_LOG`                        | Path of JSONL audit log (default `~/.xiq-se-mcp/audit-<label>.jsonl`) |
| `XIQSE_LOG_LEVEL`                        | `debug` / `info` (default) / `warn` / `error`; logs go to stderr      |
| `XIQSE_TIMEOUT_MS`                       | Per-request timeout, default 30000                                    |

### Claude Desktop bundle (MCPB, built 2026-12-21)

- `npm run mcpb` (`scripts/build-mcpb.ts`) writes `build/xiq-se-mcp-<version>.mcpb`. It stages `dist/` (without source
  maps), `package.json`, `README.md`, `LICENSE` and a production-only `npm ci`, so the working tree is never packed as is
  (this replaces the earlier `.mcpbignore`). It refuses to pack a `schema.idl`.
- The keyring is a native module. The bundle carries it for macOS, Windows and Linux (glibc), each on arm64 and x64; the
  packages are downloaded with `npm pack` and checked against the hashes in `package-lock.json`.
- Manifest: `mcpb/manifest.json` (spec 0.3); the version comes from `package.json`. Every `user_config` field has a
  default, because Claude Desktop passes an unset field without one as a literal `${user_config.…}`.
- **Two ways to configure in Desktop** (chosen 2026-12-21, so that users without Node can use the bundle): fill in the form
  for **one** instance (env variables, secrets kept by Desktop in the OS keychain), or leave the host empty to use the
  profiles file (many instances, managed with the CLI). The form has no choice list, so without `XIQSE_AUTH` a username
  and no client ID means Basic. Turning "Allow changes" on in the form is the explicit write switch in that mode.
- Confirmed by the maintainer (2026-12-21): the bundle works in Claude Desktop on macOS. It needed the Local Network
  permission for Claude (_System Settings → Privacy & Security → Local Network_) and a restart of the app.
- Not tried yet: Windows and Linux. Not done: icon, signing. Open: several instances for users without Node.

## 8. Roadmap

**Maintainer's order (2026-12-21):** mock server (step 4, done) → write mode (step 11) → MCPB packaging (step 10) → commit and
publish on GitHub.

Updated 2026-12-18. Workflows are a main use case, so they are split into a read-only stage (the user runs a workflow in
XIQ-SE, the MCP reads its result) and a write stage (the MCP starts the workflow and collects the result).

1. Scaffold: npm + TypeScript (strict, ESM), `vitest`, ESLint + Prettier, NBI client (OAuth + renewal, Basic, TLS options, GraphQL variables, error mapping), audit log, `check_connection` — **done**
2. Profiles with secrets in the OS credential store, `profile` commands, `list_profiles` — **done**
3. Generic tools: `search_api`, `describe_type`, `run_query` — **done**
4. Mock XIQ-SE and CI — **done** (`test/mock/`: a real HTTPS server with a self-signed certificate, hand-written `schema.graphql` and fixtures, serving OAuth, `schema.idl` and `/nbi/graphql` through graphql-js; `test/e2e.test.ts` runs the whole stack against it. Extended 2026-12-21: it reproduces the real quirks (`#` comments, undeclared scalars, an empty type, HTML login page on 401, 600 s token, "Internal Server Error" for unset variables) and covers secret redaction, truncation, token renewal and profile separation. Fixtures copy the shapes seen in the lab, but every value is invented (RFC 5737 / 7042 ranges): never paste lab responses into the repo. GitHub Actions in `.github/workflows/ci.yml`: typecheck, lint, test, build on Node 20 and 22, Linux/Windows because of the native keyring binaries, plus `npm audit`. macOS was removed on 2026-12-24 (maintainer's decision: GitHub often assigned no macOS runner), so it is checked locally before a release, see DEVELOPMENT.md). Still to add: an eval set of natural-language prompts → expected tool calls
5. **Workflows, read-only stage:** the user starts a workflow in XIQ-SE and the MCP reads status and result. Verified by the maintainer on the lab (2026-12-18) with the generic `run_query` (`workflows { completedExecutions / execution }`). Remaining: dedicated tools `list_workflows`, `describe_workflow`, `get_execution` with parsing of `activityResults.output` and secret filtering, if the generic tool proves too clumsy
6. ~~Network tools with our own logic (`inventory_summary`, `list_devices`, `export_inventory`)~~ — **parked** (2026-12-18); the generic tools cover inventory questions for now. Revisit after release if real use shows a need
7. Access Control read tools, if still needed
8. Prompts, including ones that read workflow results (e.g. "show the result of the last run of workflow X")
9. **Release preparation, v0.1:** security review (`run_query` guard and allowlist, secret filter, audit log content, TLS-off default, file paths), SECURITY.md (private vulnerability reporting), CONTRIBUTING.md, CHANGELOG, issue/PR templates, `docs/SETUP.md` (OAuth client in Client API Access step by step, minimal read-only role, OAuth vs Basic, `--ca-cert`), disclaimer (unofficial, no warranty, trademarks, use a read-only account), tested XIQ-SE versions, README fixes, check that no text copied from Extreme's schema is in the repo
10. MCPB packaging — **bundle built 2026-12-21** (§7), npm publish and release still open (bundle from a production-only install, `npm ci --omit=dev`; per-platform keyring binaries; `manifest.json`; how Desktop-only users without Node add profiles), npm publish with provenance (check that the name `xiq-se-mcp` is free), tag and GitHub Release
11. Write mode (plan/apply) for initial mutations — **built 2026-12-21** (§5 "Write mode as built"), mutations not yet
    tried on a real instance. Original scope: Include a way to switch a profile's working mode to write (allow mutations and the state-changing queries listed in §4, e.g. policy `openDomain`/`closeDomain`) and back to read-only; the switch must be explicit and per profile, never implicit
12. **Workflows, write stage:** **built 2026-12-23** as `plan_change` `run_workflow` (§5 "Running workflows"). Not built: `stopWorkflow`, running without write mode
13. Companion workflows shipped in the repo (CLI show, archived config), see §6

Publishing v0.1 can happen after step 9 (generic tools plus read-only workflow results) or earlier; the repo owner
publishes on their own GitHub account and keeps the existing git author data.

**Release v0.1.0 (2026-12-21):** public repository `bspiewa/xiq-se-mcp`; the `.mcpb` is attached to the GitHub Release,
npm is not published yet. `README.md` is for people who only install the bundle; the rest lives in `docs/INSTALL.md`,
`docs/HOW-IT-WORKS.md` and `docs/DEVELOPMENT.md`.

## 9. Open questions (to verify in the lab)

- Write mode on a real instance: what do `PENDING` results look like (none seen so far)? Does `reauthenticate` really
  reauthenticate a connected client? XIQ-SE answers `SUCCESS` (§4, 2026-12-23); check _End-System Events_ with a live client.
  (Adding and removing a MAC, `rediscoverDevices` and `createArchive` worked on 26.11.10.77.)
- Meaning of the `Device.status` integer values (1 = up seen; others unknown)
- Can policy reads with `fromDatabase: true` be allowlisted (do they leave the domain cache untouched)?
- ~~`createArchive` with the device id: does it create an archive that does not exist yet?~~ Yes (§4, 2026-12-23).
- Workflow result format in `activityResults.output` for CLI output
- Can workflow scripts read Inventory Manager archive files?
- Target platforms for show-command allowlist (EXOS/Switch Engine, VOSS/Fabric Engine, others)
- ~~Does XIQ-SE push generated SNMPv3/CLI credentials to devices?~~ Yes, on ZTP+ and script/workflow onboarding (see §5 "Credential profiles").
- Which customer workflows (if any) to allowlist as read-only
- CSV only, or XLSX export too?
- ~~Device lookup by IP only, or also sysName/nickName?~~ NBI has only `device(ip)`; name lookup = client-side filter over `devices`.
- ~~OAuth token response shape~~ verified (see §4 "Verified in the lab").
- ~~Minimal read-only role for consultants~~ A custom group with the seven _Northbound Interface Read Access_
  capabilities works (§4, 2026-12-23). The setup is in `docs/INSTALL.md`. Still open: are all seven
  needed?
- **Alarms / events:** the NBI (26.02 and 26.11) has **no** alarm or event-log query. Options for the "verify reported alarms" use case:
  (a) device state from `devices` (`status`, `up/down`, `sysUpTime` → recent reboot) plus `siteTree` health metrics — available now;
  (b) a companion workflow that reads alarms (feasibility: can a workflow script query the alarm list?);
  (c) another XIQ-SE API, if one exposes alarms — to investigate.
