/** Keep a tool response small enough for the model: cut the longest lists. */
export interface Limited {
  data: unknown;
  /** One line per list that was cut; empty if nothing was. */
  notes: string[];
}

interface Found {
  list: unknown[];
  path: string;
}

function longestList(value: unknown, path: string): Found | undefined {
  if (value === null || typeof value !== "object") return undefined;
  let best: Found | undefined = Array.isArray(value) ? { list: value, path } : undefined;
  for (const [key, child] of Object.entries(value)) {
    const found = longestList(child, Array.isArray(value) ? path : `${path}.${key}`);
    if (found && found.list.length > (best?.list.length ?? 0)) best = found;
  }
  return best;
}

export function limitSize(data: unknown, maxChars: number): Limited {
  // A deep copy, because we shorten lists in place.
  const copy = structuredClone(data);
  const totals = new Map<unknown[], { path: string; total: number }>();

  while (JSON.stringify(copy).length > maxChars) {
    const found = longestList(copy, "data");
    if (!found || found.list.length <= 1) {
      return {
        data: null,
        notes: [`The result is larger than ${maxChars} characters. Select fewer fields.`],
      };
    }
    if (!totals.has(found.list)) {
      totals.set(found.list, { path: found.path, total: found.list.length });
    }
    found.list.length = Math.floor(found.list.length / 2);
  }

  const notes = [...totals].map(
    ([list, { path, total }]) =>
      `TRUNCATED ${path}: showing ${list.length} of ${total} items. Select fewer fields or use paging arguments.`,
  );
  return { data: copy, notes };
}
