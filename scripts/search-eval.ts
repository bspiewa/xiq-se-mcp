/**
 * Offline comparison of search methods for `search_api`.
 *
 *   npx tsx scripts/search-eval.ts [path/to/schema.idl]
 *
 * Needs schema.idl (git-ignored) and writes docs/search-eval-results.md. The first
 * run downloads two models from huggingface.co into ~/.cache/xiq-se-mcp-models
 * (or XIQSE_MODEL_CACHE). The server itself never loads or downloads a model.
 */
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { env, pipeline, type FeatureExtractionPipeline } from "@huggingface/transformers";
import { buildIndex } from "../src/schema/store.js";
import { createBm25Engine, expand, tokenize } from "../src/search/bm25.js";
import type { SearchDocument, SearchEngine } from "../src/search/engine.js";

type Kind = "query" | "mutation";
type Lang = "en" | "pl";

interface Case {
  en: string;
  pl: string;
  /** Any of these operations counts as a correct answer. */
  expected: string[];
  kind?: Kind;
  type?: string;
}

const ROOT = join(import.meta.dirname, "..");
const SETS = { dev: "docs/search-eval.json", "held-out": "docs/search-eval-heldout.json" };
type SetName = keyof typeof SETS;
const RRF_K = 60;

env.cacheDir = process.env.XIQSE_MODEL_CACHE ?? join(homedir(), ".cache", "xiq-se-mcp-models");

// ---------- Variants ----------

/** An engine that may still be indexing when the factory returns it. */
interface Built extends SearchEngine {
  ready?: Promise<unknown>;
}

interface Variant {
  id: string;
  label: string;
  create(documents: SearchDocument[]): Built;
}

/**
 * BM25F: like BM25, but each field is normalised by its own length before the
 * weighted counts are added. A long description therefore does not dilute a
 * match in the operation name, as it does when the name is simply repeated.
 */
function createFieldedEngine(documents: SearchDocument[]): SearchEngine {
  const K1 = 1.2;
  const B = 0.75;
  const weights = { title: 3, text: 1 };
  const names = ["title", "text"] as const;

  const count = (words: string[]) => {
    const counts = new Map<string, number>();
    for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1);
    return { counts, length: words.length };
  };
  const indexed = documents.map((d) => ({
    id: d.id,
    title: count(tokenize(d.title)),
    text: count(tokenize(d.text)),
  }));
  const average = (field: "title" | "text") =>
    indexed.reduce((sum, d) => sum + d[field].length, 0) / Math.max(indexed.length, 1) || 1;
  const averages = { title: average("title"), text: average("text") };
  const documentFrequency = new Map<string, number>();
  for (const d of indexed) {
    for (const word of new Set([...d.title.counts.keys(), ...d.text.counts.keys()])) {
      documentFrequency.set(word, (documentFrequency.get(word) ?? 0) + 1);
    }
  }

  return {
    async search(query, limit) {
      const words = [...expand(query)];
      return indexed
        .map((d) => {
          let score = 0;
          for (const [word, queryWeight] of words) {
            let frequency = 0;
            for (const field of names) {
              const tf = d[field].counts.get(word) ?? 0;
              const norm = 1 - B + (B * d[field].length) / averages[field];
              if (tf) frequency += (weights[field] * tf) / norm;
            }
            if (!frequency) continue;
            const df = documentFrequency.get(word) ?? 0;
            const idf = Math.log(1 + (indexed.length - df + 0.5) / (df + 0.5));
            score += queryWeight * idf * ((frequency * (K1 + 1)) / (frequency + K1));
          }
          return { id: d.id, score };
        })
        .filter((hit) => hit.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map((hit) => hit.id);
    },
  };
}

/** "deviceBySerialNumber" → "device By Serial Number": models read words, not camelCase. */
const splitCamelCase = (text: string) =>
  text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]{2,})([A-Z][a-z]{2,})/g, "$1 $2");

const modelLoadMs = new Map<string, number>();

async function loadModel(name: string): Promise<FeatureExtractionPipeline> {
  const start = performance.now();
  // q8 = the int8 "quantized" ONNX file.
  const model = await pipeline("feature-extraction", name, { dtype: "q8" });
  modelLoadMs.set(name, performance.now() - start);
  return model;
}

function embeddingEngine(
  model: FeatureExtractionPipeline,
  prefix: { query: string; passage: string },
): (documents: SearchDocument[]) => Built {
  // One text per call: with int8 models, padding in a batch changes the vectors slightly.
  const embed = async (text: string) => {
    const output = await model(text, { pooling: "mean", normalize: true });
    return output.data as Float32Array;
  };
  return (documents) => {
    const index = (async () => {
      const vectors: { id: string; vector: Float32Array }[] = [];
      for (const d of documents) {
        const text = `${prefix.passage}${splitCamelCase(d.title)}. ${splitCamelCase(d.text)}`;
        vectors.push({ id: d.id, vector: await embed(text) });
      }
      return vectors;
    })();
    return {
      ready: index,
      async search(query, limit) {
        const q = await embed(prefix.query + query);
        // Vectors are normalised, so the dot product is the cosine similarity.
        return (await index)
          .map(({ id, vector }) => ({ id, score: vector.reduce((s, v, i) => s + v * q[i]!, 0) }))
          .sort((a, b) => b.score - a.score)
          .slice(0, limit)
          .map((hit) => hit.id);
      },
    };
  };
}

/** Reciprocal rank fusion: each engine adds 1 / (k + rank) to every id it returns. */
function fused(...factories: Variant["create"][]): Variant["create"] {
  return (documents) => {
    const engines = factories.map((create) => create(documents));
    return {
      ready: Promise.all(engines.map((e) => e.ready)),
      async search(query, limit) {
        const scores = new Map<string, number>();
        for (const engine of engines) {
          const ids = await engine.search(query, documents.length);
          ids.forEach((id, i) => scores.set(id, (scores.get(id) ?? 0) + 1 / (RRF_K + i + 1)));
        }
        return [...scores]
          .sort((a, b) => b[1] - a[1])
          .slice(0, limit)
          .map(([id]) => id);
      },
    };
  };
}

// ---------- Measurement ----------

interface Outcome {
  set: SetName;
  lang: Lang;
  kind: Kind;
  type: string;
  question: string;
  expected: string[];
  /** 1-based position of the first correct operation; Infinity if not returned. */
  rank: number;
  top: string | undefined;
  empty: boolean;
  ms: number;
}

const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / Math.max(values.length, 1);
const median = (values: number[]) => [...values].sort((a, b) => a - b)[values.length >> 1] ?? 0;
const percent = (values: boolean[]) => `${(100 * mean(values.map(Number))).toFixed(0)}%`;
const recall = (o: Outcome[], k: number) => percent(o.map((x) => x.rank <= k));
const mrr = (o: Outcome[]) => mean(o.map((x) => 1 / x.rank)).toFixed(2);

function table(head: string[], rows: string[][]): string {
  return [head, head.map(() => "---"), ...rows].map((r) => `| ${r.join(" | ")} |`).join("\n");
}

/** Wrong first answers, grouped by (expected → returned) over all sets and languages. */
function confusions(outcomes: Outcome[]): string {
  const groups = new Map<string, Outcome[]>();
  for (const o of outcomes.filter((x) => x.rank > 1)) {
    const key = `${o.expected[0]}\n${o.top ?? "(no results)"}`;
    groups.set(key, [...(groups.get(key) ?? []), o]);
  }
  const worst = [...groups].sort(
    (a, b) => b[1].length - a[1].length || mean(b[1].map(missed)) - mean(a[1].map(missed)),
  );
  return table(
    ["Expected", "Got first", "Count", "Not in top 5", "Example question"],
    worst.slice(0, 10).map(([key, list]) => {
      const [expected, got] = key.split("\n") as [string, string];
      const example = list[0]!;
      return [
        expected,
        got,
        String(list.length),
        String(list.filter((o) => o.rank > 5).length),
        `${example.question.replaceAll("|", "\\|")} (${example.set}, ${example.lang})`,
      ];
    }),
  );
}
const missed = (o: Outcome) => Number(o.rank > 5);

// ---------- Run ----------

const schemaPath = process.argv[2] ?? join(ROOT, "schema.idl");
const sdl = await readFile(schemaPath, "utf8");

// The server's own document builder; this factory only records what it is given.
const corpus: SearchDocument[][] = [];
const { operations } = buildIndex(sdl, (documents) => {
  corpus.push(documents);
  return { search: async () => [] };
});
const [queryDocs, mutationDocs] = corpus as [SearchDocument[], SearchDocument[]];
const documentsOf = { query: queryDocs, mutation: mutationDocs };

const cases: (Case & { set: SetName; kinds: Kind[] })[] = [];
const unknown = new Set<string>();
for (const set of Object.keys(SETS) as SetName[]) {
  for (const item of JSON.parse(await readFile(join(ROOT, SETS[set]), "utf8")) as Case[]) {
    for (const name of item.expected) if (!operations.has(name)) unknown.add(name);
    // The dev set has no `kind`: take it from the expected operations (may be both).
    const kinds = item.kind
      ? [item.kind]
      : [...new Set(item.expected.flatMap((name) => operations.get(name)?.kind ?? []))];
    cases.push({ ...item, set, kinds });
  }
}

const miniLm = await loadModel("Xenova/all-MiniLM-L6-v2");
const e5 = await loadModel("Xenova/multilingual-e5-small");

const bm25 = (options: Parameters<typeof createBm25Engine>[1]) => (d: SearchDocument[]) =>
  createBm25Engine(d, options);
const eSmall = embeddingEngine(e5, { query: "query: ", passage: "passage: " });

const variants: Variant[] = [
  { id: "A", label: "BM25, no synonyms", create: bm25({ synonyms: false }) },
  { id: "B", label: "BM25 + synonyms (current)", create: bm25({}) },
  { id: "B1", label: "B with name weight x1 (control)", create: bm25({ titleWeight: 1 }) },
  { id: "C", label: "BM25F name x3, text x1, + synonyms", create: createFieldedEngine },
  {
    id: "D",
    label: "all-MiniLM-L6-v2",
    create: embeddingEngine(miniLm, { query: "", passage: "" }),
  },
  { id: "E", label: "multilingual-e5-small", create: eSmall },
  { id: "F", label: `RRF (k=${RRF_K}) of B and E`, create: fused(bm25({}), eSmall) },
];

const results: { variant: Variant; indexMs: number; outcomes: Outcome[] }[] = [];
for (const variant of variants) {
  const start = performance.now();
  const engines = {
    query: variant.create(documentsOf.query),
    mutation: variant.create(documentsOf.mutation),
  };
  await Promise.all([engines.query.ready, engines.mutation.ready]);
  const indexMs = performance.now() - start;

  const outcomes: Outcome[] = [];
  for (const item of cases) {
    for (const lang of ["en", "pl"] as const) {
      // Mixed-kind dev cases: search both lists and keep the better position.
      let best: Omit<Outcome, "set" | "lang" | "type" | "question" | "expected" | "ms"> | undefined;
      let ms = 0;
      for (const kind of item.kinds) {
        const before = performance.now();
        const ids = await engines[kind].search(item[lang], documentsOf[kind].length);
        ms += performance.now() - before;
        const at = ids.findIndex((id) => item.expected.includes(id));
        const rank = at < 0 ? Infinity : at + 1;
        if (!best || rank < best.rank) best = { kind, rank, top: ids[0], empty: ids.length === 0 };
      }
      if (!best) continue;
      outcomes.push({
        ...best,
        set: item.set,
        lang,
        type: item.type ?? "(none)",
        question: item[lang],
        expected: item.expected,
        ms,
      });
    }
  }
  results.push({ variant, indexMs, outcomes });
  console.error(`${variant.id} done`);
}

// ---------- Report ----------

const METRICS = ["Variant", "n", "R@1", "R@3", "R@5", "MRR", "No correct in top 5", "No results"];
const metricsTable = (keep: (o: Outcome) => boolean) =>
  table(
    METRICS,
    results.map(({ variant, outcomes }) => {
      const o = outcomes.filter(keep);
      return [
        `${variant.id}. ${variant.label}`,
        String(o.length),
        recall(o, 1),
        recall(o, 3),
        recall(o, 5),
        mrr(o),
        percent(o.map((x) => x.rank > 5)),
        percent(o.map((x) => x.empty)),
      ];
    }),
  );

/** One row per group, one column per variant: "R@5 / MRR". */
const breakdown = (set: SetName, lang: Lang, field: "kind" | "type") => {
  const inSet = (o: Outcome) => o.set === set && o.lang === lang;
  const groups = [...new Set(results[0]!.outcomes.filter(inSet).map((o) => o[field]))].sort();
  return table(
    [field, "n", ...results.map((r) => r.variant.id)],
    groups.map((group) => {
      const of = (o: Outcome[]) => o.filter((x) => inSet(x) && x[field] === group);
      return [
        group,
        String(of(results[0]!.outcomes).length),
        ...results.map((r) => `${recall(of(r.outcomes), 5)} / ${mrr(of(r.outcomes))}`),
      ];
    }),
  );
};

const SECTIONS = (["held-out", "dev"] as const).flatMap((set) =>
  (["en", "pl"] as const).map((lang) => ({ set, lang, title: `${set}, ${lang.toUpperCase()}` })),
);

const report = [
  "# search_api: comparison of search methods",
  "Generated by `npx tsx scripts/search-eval.ts`; do not edit by hand.",
  `Schema: ${/Version:\s*(\S+)/.exec(sdl)?.[1] ?? "unknown"}, ${queryDocs.length} queries and ${mutationDocs.length} mutations. Node ${process.version}, ${process.platform}-${process.arch}.`,
  [
    "- Queries and mutations are ranked in separate lists, as in `search_api`.",
    "- R@k: share of questions with at least one acceptable operation in the first k.",
    "- MRR: mean of 1/position of the first acceptable operation (0 if not returned).",
    "- No results: the engine returned nothing at all (only BM25 can).",
    "- Held-out sets `kind`; for dev it comes from the expected operations.",
    "- The synonym dictionary and own descriptions were written with the **dev** questions in view.",
    "- B already repeats the name three times, so C differs only in how fields are normalised (BM25F). B1 shows what the name weight is worth.",
    "- Embedded text: operation name split into words, description, argument names, result type. Models are int8 (q8) ONNX, run by native `onnxruntime-node`.",
  ].join("\n"),
  ...SECTIONS.flatMap((s) => [
    `## ${s.title}`,
    metricsTable((o) => o.set === s.set && o.lang === s.lang),
  ]),
  "## By kind (R@5 / MRR)",
  ...SECTIONS.flatMap((s) => [`### ${s.title}`, breakdown(s.set, s.lang, "kind")]),
  "## By question type, held-out (R@5 / MRR)",
  ...(["en", "pl"] as const).flatMap((lang) => [
    `### held-out, ${lang.toUpperCase()}`,
    breakdown("held-out", lang, "type"),
  ]),
  "## Speed",
  table(
    ["Variant", "Index build (ms)", "Query median (ms)", "Query mean (ms)"],
    results.map(({ variant, indexMs, outcomes }) => [
      variant.id,
      indexMs.toFixed(0),
      median(outcomes.map((o) => o.ms)).toFixed(2),
      mean(outcomes.map((o) => o.ms)).toFixed(2),
    ]),
  ),
  `Index build excludes loading the model: ${[...modelLoadMs].map(([n, ms]) => `${n} ${ms.toFixed(0)} ms`).join(", ")} (includes the download on a first run).`,
  "## Ten most frequent mistakes per variant",
  "A mistake is a question whose first result is not acceptable; counted over both sets and both languages.",
  ...results.flatMap((r) => [`### ${r.variant.id}. ${r.variant.label}`, confusions(r.outcomes)]),
  ...(unknown.size
    ? [`## Expected operations missing from the schema`, [...unknown].join(", ")]
    : []),
];

await writeFile(join(ROOT, "docs/search-eval-results.md"), `${report.join("\n\n")}\n`);
console.error("Wrote docs/search-eval-results.md");
