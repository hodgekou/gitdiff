// Path lists for stage / unstage requests.

export interface PathEntry {
  path: string;
  oldPath?: string | null;
}

/**
 * The paths of `files` plus the original path of every rename / copy, deduplicated (first occurrence
 * order). Unstaging only the new path of a staged rename leaves the old path staged as a deletion and
 * the new one untracked; resetting both restores the index entry for each side.
 */
export function withOldPaths(files: readonly PathEntry[]): string[] {
  const out = new Set<string>();
  for (const f of files) {
    out.add(f.path);
    if (f.oldPath && f.oldPath !== f.path) out.add(f.oldPath);
  }
  return [...out];
}
