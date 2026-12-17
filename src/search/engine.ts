/**
 * What `search_api` needs from a search method. BM25 is the first one; an
 * embedding engine can replace it by implementing the same two types.
 *
 * (Python analogy: `SearchEngine` is a `typing.Protocol` — any object with a
 * matching `search` method fits, no inheritance needed.)
 */
export interface SearchDocument {
  id: string;
  /** The most telling text, e.g. the operation name. */
  title: string;
  /** Descriptions, argument and type names. */
  text: string;
}

export interface SearchEngine {
  /** Ids of the best matches, best first. Async, so a model can be used. */
  search(query: string, limit: number): Promise<string[]>;
}

export type SearchEngineFactory = (documents: SearchDocument[]) => SearchEngine;
