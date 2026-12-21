# Development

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

`npm run mcpb` builds the Claude Desktop bundle in `build/`.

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
  [search-eval.json](search-eval.json). The test fails if more than 10 miss, so a change to the BM25
  engine, the synonyms or the operation descriptions that hurts ranking is caught.

### Search evaluation

`scripts/search-eval.ts` compares search methods offline on two question sets, each question with the operation(s) that
count as correct:

- [search-eval.json](search-eval.json): 35 questions, used while tuning the synonyms and descriptions
  (optimistic);
- [search-eval-heldout.json](search-eval-heldout.json): 80 questions the synonyms were **not** written
  for, the honest measure. Each is tagged with a type (e.g. `vague`).

```bash
npx tsx scripts/search-eval.ts [path/to/schema.idl]
```

It writes [search-eval-results.md](search-eval-results.md) with recall at 1, 3 and 5, MRR, the share of
questions with no result, and a breakdown by question type, in English and Polish. The first run downloads two
embedding models for comparison (`@huggingface/transformers`, a devDependency). The server itself never loads or
downloads a model. The current choice, BM25 with synonyms, finds the right operation in the top 5 for 79% of
held-out English questions; the reasoning is in [DESIGN.md](DESIGN.md) §5.

To add a regression case, append `{ "en": "...", "pl": "...", "expected": ["network.devices"], "kind": "query" }` to the
held-out file (the operation names come from `search_api` or `describe_type`) and re-run the script.

See [DESIGN.md](DESIGN.md) for decisions, verified NBI facts and the roadmap.
