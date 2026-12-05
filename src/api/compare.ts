// Typed wrapper around src-tauri/src/compare.rs (compare two tags, read-only).
import { invoke } from "@tauri-apps/api/core";
import type { PrCommit, PrFileChange } from "./pr";

export interface TagCompare {
  base: string;
  head: string;
  baseSha: string;
  headSha: string;
  /** commits in `head` but not in `base`, newest first, capped (see `totalCommits`) */
  commits: PrCommit[];
  totalCommits: number;
  files: PrFileChange[];
  /** the fetch from the remote failed: the local tags were compared */
  fetchError: string | null;
}

export const compareApi = {
  /** Fetch both tags from `remote` (unless null), then compare them locally. */
  tags: (repo: string, remote: string | null, base: string, head: string) =>
    invoke<TagCompare>("compare_tags", { repo, remote, base, head }),
};
