/**
 * BM25: classic keyword ranking. A document scores higher when it contains the
 * query words often, rare words count more, and long documents are penalised.
 */
import type { SearchDocument, SearchEngine } from "./engine.js";
import { SYNONYMS } from "./synonyms.js";

const K1 = 1.2;
const B = 0.75;
const TITLE_WEIGHT = 3;
const SYNONYM_WEIGHT = 0.6;

const STOPWORDS = new Set(
  "a all an and are at be by do does for from get how i in is it list me my of on or show that the this to what which who with".split(
    " ",
  ),
);

/** Crude English stemmer: enough to match "devices" with "device". */
function stem(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && word.endsWith("ches")) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

/** "deviceBySerialNumber" / "addMACToGroup" → lowercase words. */
export function tokenize(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]{2,})([A-Z][a-z]{2,})/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "" && !STOPWORDS.has(word))
    .map(stem);
}

const synonyms = new Map(
  Object.entries(SYNONYMS).map(([word, extra]) => [stem(word), tokenize(extra)]),
);

/** Query words with weights: the user's own count fully, synonyms less. */
export function expand(query: string, useSynonyms = true): Map<string, number> {
  const words = tokenize(query);
  const weights = new Map<string, number>();
  for (const word of useSynonyms ? words : []) {
    for (const extra of synonyms.get(word) ?? []) weights.set(extra, SYNONYM_WEIGHT);
  }
  for (const word of words) weights.set(word, 1);
  return weights;
}

/** Switches for `scripts/search-eval.ts`; the server uses the defaults. */
export interface Bm25Options {
  synonyms?: boolean;
  titleWeight?: number;
}

export function createBm25Engine(
  documents: SearchDocument[],
  { synonyms: useSynonyms = true, titleWeight = TITLE_WEIGHT }: Bm25Options = {},
): SearchEngine {
  const indexed = documents.map(({ id, title, text }) => {
    const titleWords = tokenize(title);
    const words = [...Array<string[]>(titleWeight).fill(titleWords).flat(), ...tokenize(text)];
    const counts = new Map<string, number>();
    for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1);
    return { id, counts, length: words.length };
  });
  const averageLength =
    indexed.reduce((sum, doc) => sum + doc.length, 0) / Math.max(indexed.length, 1);
  const documentFrequency = new Map<string, number>();
  for (const { counts } of indexed) {
    for (const word of counts.keys()) {
      documentFrequency.set(word, (documentFrequency.get(word) ?? 0) + 1);
    }
  }

  return {
    async search(query, limit) {
      const weights = [...expand(query, useSynonyms)];
      return indexed
        .map((doc) => {
          let score = 0;
          for (const [word, weight] of weights) {
            const frequency = doc.counts.get(word);
            if (!frequency) continue;
            const df = documentFrequency.get(word) ?? 0;
            const idf = Math.log(1 + (indexed.length - df + 0.5) / (df + 0.5));
            const norm = K1 * (1 - B + (B * doc.length) / averageLength);
            score += weight * idf * ((frequency * (K1 + 1)) / (frequency + norm));
          }
          return { id: doc.id, score };
        })
        .filter((hit) => hit.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map((hit) => hit.id);
    },
  };
}
