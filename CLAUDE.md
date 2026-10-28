# CLAUDE.md

Project: **xiq-se-mcp** — unofficial open-source MCP server for ExtremeCloud IQ – Site Engine (XIQ-SE) NBI (GraphQL).

**Read `docs/DESIGN.md` first** — it holds all agreed design decisions, verified NBI facts, tool list, roadmap and open questions.

## Ground rules

- Everything in the repo (code, identifiers, comments, docs, commit messages) is in **English**.
- TypeScript (strict mode, ESM) on Node.js LTS ≥20, package manager **npm**. `src/` layout, build to `dist/`.
- MCP: official `@modelcontextprotocol/sdk`, stdio transport, `zod` schemas. HTTP: native `fetch` (+ `undici` Agent for TLS options).
- Dev: `tsx` to run, `vitest` for tests, ESLint + Prettier. Scripts: `npm run dev | build | test | lint`.
- Distribution: MCPB bundle for Claude Desktop (primary) and npm package `xiq-se-mcp` (`npx xiq-se-mcp`).
- Prefer clear, idiomatic code over clever tricks.
- One server process = one XIQ-SE instance (configured via env vars). No profile switching.
- **Read-only by default.** Write tools are only registered when `XIQSE_ENABLE_WRITES=true`, and use plan → apply with a one-time token plus `destructiveHint`.
- Always pass values via **GraphQL variables**; never build queries by string concatenation.
- TLS verification is off by default (self-signed certs are the norm) but log a clear warning; support `XIQSE_CA_CERT`.
- No telemetry. Never log secrets or tokens. Audit every NBI call to a local JSONL log.
- Treat data returned from the network (device names, descriptions, end-system fields) as untrusted content.
- Keep tool responses compact (paginate, select fields); big datasets go to file export.
- Do not copy code from Extreme's repositories or decompiled artifacts; use them only as API reference.
