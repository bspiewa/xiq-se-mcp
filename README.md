# xiq-se-mcp

Unofficial [MCP](https://modelcontextprotocol.io) server for **ExtremeCloud IQ – Site Engine (XIQ-SE)**. It lets an
AI assistant (Claude Desktop, Claude Code, any MCP client) answer questions about a network by talking to the XIQ-SE
**Northbound Interface (NBI, GraphQL)**.

> **Not affiliated with Extreme Networks.** Early development (v0.1): the generic read-only tools and a first set of
> confirmed changes work; nothing is published yet (see [Status](#status)).

## What it does

XIQ-SE exposes about 270 GraphQL operations. Instead of one MCP tool per operation, the server offers a few generic
tools that cover the whole NBI:

1. the assistant describes what it needs → `search_api` returns matching operations with a ready-to-edit query,
2. it adjusts the fields and sends the query → `run_query` validates and runs it, read-only,
3. it explains a type it is unsure about → `describe_type`.

Typical questions: _"How many devices are offline at site X?"_, _"Which firmware runs on the access switches?"_,
_"Where is this MAC address connected?"_

Design principles (details in [docs/DESIGN.md](docs/DESIGN.md)):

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
        tools["Tools<br/>list_profiles · check_connection<br/>search_api · describe_type · run_query"]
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

### Request flow: `search_api` and `run_query`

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

## Requirements

- Node.js ≥ 20.18.1
- An XIQ-SE instance with the NBI enabled and an account that has the _Northbound API → Northbound Interface_
  capability. Either:
  - an OAuth client (_Administration → Client API Access_) – recommended, or
  - a username and password (HTTP Basic).
- XIQ-SE silently filters results by the account's role, so an empty list can mean missing permissions rather than
  missing data.

## Installation

The npm package and the Claude Desktop bundle (MCPB) are **not published yet**. For now, build from source:

```bash
git clone <this repository> xiq-se-mcp
cd xiq-se-mcp
npm install
npm run build
npm run mcpb    # optional: Claude Desktop bundle in build/
```

### Claude Desktop bundle

Open the `.mcpb` file with Claude Desktop (or drag it into _Settings → Extensions_). Node.js is not needed on that
machine. In the extension settings, either:

- fill in the host and account of **one** XIQ-SE instance (the secret is kept in the OS keychain), or
- leave the host empty to use the profiles below (one per instance).

**macOS:** allow Claude to access the local network (_System Settings → Privacy & Security → Local Network_), then
restart Claude Desktop. Without this the server cannot reach an XIQ-SE on your local network.

## Configuration: profiles

Add one profile per XIQ-SE instance. The client secret (or password) is **prompted for** and stored in the OS
credential store. Never pass it as an argument.

```bash
# OAuth client (Client ID + Client Secret); the secret is prompted for
node dist/index.js profile add lab --host xiqse.example.com --client-id <your-client-id>

# or username / password; the password is prompted for
node dist/index.js profile add lab --host xiqse.example.com --username <your-user-name>

node dist/index.js profile modify lab --mode write      # or read-only; also --host, --port, --ca-cert, ...
node dist/index.js profile list
node dist/index.js profile test lab
node dist/index.js profile remove lab
```

`profile add` checks the login before saving (`--no-check` skips this). Other options: `--port` (default 8443),
`--ca-cert <pem>`, `--tls-verify`, `--output-dir`, `--enable-writes`, `--replace`.
Restart the MCP server after changing profiles.

Profile names are lowercase. The profiles file is `~/.xiq-se-mcp/profiles.json` (override with
`XIQSE_PROFILES_FILE`). It holds no secrets, and unknown keys are rejected.

**TLS:** XIQ-SE usually has a self-signed certificate, so verification is **off by default** and a warning is logged.
Use `--ca-cert` to verify against your own CA.

Environment variables: `XIQSE_LOG_LEVEL` (`debug`/`info`/`warn`/`error`, logs go to stderr), `XIQSE_TIMEOUT_MS`
(default 30000), `XIQSE_PROFILES_FILE`. A single-instance mode without a profiles file (`XIQSE_HOST` and related
variables) exists for CI and quick tests, see [docs/DESIGN.md](docs/DESIGN.md) §7.

## Usage

Register the built server with your MCP client. Replace the path with the location of your clone.

### Claude Code

```bash
claude mcp add xiq-se -- node /absolute/path/to/xiq-se-mcp/dist/index.js
```

### Claude Desktop (without the bundle)

Add the server to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "xiq-se": {
      "command": "node",
      "args": ["/absolute/path/to/xiq-se-mcp/dist/index.js"]
    }
  }
}
```

Then ask in plain language and name the customer or profile: _"On the lab instance, which devices are down?"_
If you do not say which profile, the assistant **is told to ask rather than guess.**

### Tools

Every tool except `list_profiles` takes a required `profile` argument. `plan_change` and `apply_change` exist only when some profile is in
write mode; all other tools are read-only.

| Tool               | What it does                                                                                                                             |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `list_profiles`    | Lists configured profiles (host, mode). Reads no secrets.                                                                                |
| `check_connection` | Logs in and reports the XIQ-SE version and the account's roles.                                                                          |
| `search_api`       | Finds NBI operations for a task described **in English**. Returns ranked queries and, separately, mutations, each with a query template. |
| `describe_type`    | Shows the fields of a GraphQL type, enum or input.                                                                                       |
| `run_query`        | Runs one read-only GraphQL query. Values go in `variables`. Refuses mutations, state-changing queries and secret fields.                 |
| `plan_change`      | Checks the current state and describes one change. Changes nothing and returns a one-time token.                                         |
| `apply_change`     | Sends the planned change. The token is valid for 10 minutes, once, for the same profile.                                                 |

Large results are cut to about 40 000 characters, and the cut is reported.

### Making changes

Enable write mode for one profile with `profile modify <name> --mode write` and restart the server. Supported changes:
add or remove a MAC address in an end-system group, reauthenticate an end system, rediscover devices and archive device
configurations. Nothing else can be changed: the assistant cannot write its own mutations. It is told to show you the
plan and wait for your agreement. Switching a profile back with `--mode read-only` blocks changes at once.

## Development

```bash
npm run dev          # run the server from source (tsx)
npm run build        # compile to dist/
npm run typecheck
npm run lint         # eslint + prettier --check
npm run format       # prettier --write
npm test
```

Layout: `src/nbi/` (HTTP, auth, client), `src/schema/` (parsing, index, guard, secret filter, size cap),
`src/search/` (BM25 and synonyms), `src/tools/` (MCP tools), `src/profiles.ts`, `src/secrets.ts`, `src/cli.ts`,
`src/audit.ts`.

## Testing

```mermaid
flowchart TB
    subgraph unit["Unit tests: npm test (no network, no XIQ-SE)"]
        u1["NBI client, OAuth, audit log, config, profiles"]
        u2["Server and tools over an in-memory MCP connection"]
        u3["Guard, secret redaction, size cap, query templates<br/>(hand-written mini schema)"]
    end
    subgraph reg["Regression tests: need a downloaded schema.idl"]
        r1["Every runnable query has a valid template"]
        r2["Search finds the expected operation<br/>for the dev question set"]
    end
    subgraph eval["Offline evaluation: scripts/search-eval.ts"]
        e1["Dev set: 35 questions"]
        e2["Held-out set: 80 questions"]
        e3["docs/search-eval-results.md<br/>R@1 / R@3 / R@5 / MRR, EN and PL"]
    end
    lab["Lab XIQ-SE<br/>(manual checks)"]
    unit --> reg --> eval --> lab
```

### Unit tests

```bash
npm test
```

[Vitest](https://vitest.dev) runs everything in `test/` without network access. A fake HTTP server stands in for XIQ-SE,
and the MCP server is exercised through an in-memory client. The tests cover profile isolation (each profile uses its
own address, credentials and token), token renewal, error mapping, the audit log, query validation and the
allowlist, secret redaction, response size limiting and `search_api` ranking on a small hand-written schema.

### Regression tests for search and tools

The real XIQ-SE schema is Extreme's copyrighted file and **is not in this repository** (`schema.idl` is git-ignored).
Download it from your own instance into the repo root, and the regression tests in `test/api.test.ts` run
automatically; without the file they are skipped:

```bash
curl -k -u <user> https://<host>:8443/nbi/graphql/schema.idl -o schema.idl   # prompts for the password
npm test
```

With the schema present, `npm test` additionally checks that:

- **every runnable query** in the schema produces a query template that passes the guard (parsing, validation,
  allowlist), so a new XIQ-SE version cannot silently break a tool, and
- **`search_api` still finds the expected operation** (right answer in the top 5) for most of the 35 questions in
  [docs/search-eval.json](docs/search-eval.json). The test fails if more than 10 miss, so a change to the BM25
  engine, the synonyms or the operation descriptions that hurts ranking is caught.

### Search evaluation

`scripts/search-eval.ts` compares search methods offline on two question sets, each question with the operation(s) that
count as correct:

- [docs/search-eval.json](docs/search-eval.json): 35 questions, used while tuning the synonyms and descriptions
  (optimistic);
- [docs/search-eval-heldout.json](docs/search-eval-heldout.json): 80 questions the synonyms were **not** written
  for, the honest measure. Each is tagged with a type (e.g. `vague`).

```bash
npx tsx scripts/search-eval.ts [path/to/schema.idl]
```

It writes [docs/search-eval-results.md](docs/search-eval-results.md) with recall at 1, 3 and 5, MRR, the share of
questions with no result, and a breakdown by question type, in English and Polish. The first run downloads two
embedding models for comparison (`@huggingface/transformers`, a devDependency). The server itself never loads or
downloads a model. The current choice, BM25 with synonyms, finds the right operation in the top 5 for 79% of
held-out English questions; the reasoning is in [docs/DESIGN.md](docs/DESIGN.md) §5.

To add a regression case, append `{ "en": "...", "pl": "...", "expected": ["network.devices"], "kind": "query" }` to the
held-out file (the operation names come from `search_api` or `describe_type`) and re-run the script.

## Security notes

- Never commit `schema.idl` or any credentials. Profiles hold no secrets.
- The audit log (`~/.xiq-se-mcp/audit-<profile>.jsonl`) records each NBI call; it never contains tokens or secrets.
- Free text returned by XIQ-SE (for example CLI output) can still contain sensitive values the filter cannot recognise.

## Status

Done: NBI client, audit log, profiles, `list_profiles`, `check_connection`, `search_api`, `describe_type`, `run_query`,
`plan_change`, `apply_change`, a mock XIQ-SE for tests and CI.
Planned: curated network tools (`inventory_summary`, `list_devices`, export), Access Control read tools, prompts, more
change types, workflow tools, publishing the MCPB bundle and npm package.
See the roadmap in [docs/DESIGN.md](docs/DESIGN.md) §8.

## License

MIT. XIQ-SE and ExtremeCloud IQ are trademarks of Extreme Networks, Inc.
