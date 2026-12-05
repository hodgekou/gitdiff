// Pure helpers for comparing two tags (store/compare.ts).

export interface TagLike {
  name: string;
  /** tag date (annotated) or commit date (lightweight), unix seconds */
  tagCreatedAt?: number;
}

/** Newest first; tags of the same date by version, highest first (v1.10 before v1.9). */
export function tagsNewestFirst<T extends TagLike>(tags: readonly T[]): T[] {
  return [...tags].sort((a, b) => {
    const byDate = (b.tagCreatedAt ?? -Infinity) - (a.tagCreatedAt ?? -Infinity);
    return byDate || b.name.localeCompare(a.name, undefined, { numeric: true, sensitivity: "base" });
  });
}

/** The tag to compare `head` with at first: the next older one, else (head is the oldest) the next newer. */
export function defaultBase(sorted: readonly TagLike[], head: string): string | null {
  const i = sorted.findIndex((t) => t.name === head);
  if (i < 0) return sorted[0]?.name ?? null;
  return sorted[i + 1]?.name ?? sorted[i - 1]?.name ?? null;
}

/** Order a picked pair as (older, newer) so the diff reads forward in time. */
export function orderPair(sorted: readonly TagLike[], a: string, b: string): { base: string; head: string } {
  const ia = sorted.findIndex((t) => t.name === a);
  const ib = sorted.findIndex((t) => t.name === b);
  // newest first: the larger index is the older tag
  return ia >= ib ? { base: a, head: b } : { base: b, head: a };
}

/** The remote tags are fetched from: origin, else the first one; null without remotes. */
export function compareRemote(remotes: readonly string[]): string | null {
  return remotes.includes("origin") ? "origin" : (remotes[0] ?? null);
}
