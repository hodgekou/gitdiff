// The files the right panel lists right now, in its order and with its filters, published by the panel
// (WIP, commit / stash, pull request, tag comparison). The diff view's "All files" mode shows exactly
// these, and ] / [ move through them.
import { useEffect, useRef } from "react";
import { create } from "zustand";
import type { DiffTarget } from "./repo";

export interface DiffListEntry {
  /** unique within the list, stable while the file stays listed */
  key: string;
  target: DiffTarget;
  /** section of the panel the file is listed in */
  group: "unstaged" | "staged" | "commit" | "untracked";
  /** pull request number (shows the Viewed box) */
  pr?: number;
  viewed?: boolean;
}

export interface DiffList {
  /** identity of what is listed (changes when another commit / PR / comparison is shown) */
  key: string;
  /** what is listed: "Working tree", "Commit abc1234", "PR #12", "v1 → v2" */
  title: string;
  entries: DiffListEntry[];
}

interface DiffListStore {
  /** repo root -> published list and who published it */
  lists: Record<string, { owner: number; list: DiffList }>;
  put: (root: string, owner: number, list: DiffList | null) => void;
}

export const useDiffLists = create<DiffListStore>((set, get) => ({
  lists: {},
  put: (root, owner, list) => {
    const cur = get().lists[root];
    if (!list) {
      // a panel that unmounts after the next one published must not remove the newer list
      if (!cur || cur.owner !== owner) return;
      const { [root]: _old, ...rest } = get().lists;
      set({ lists: rest });
      return;
    }
    if (cur && cur.owner === owner && cur.list === list) return;
    set({ lists: { ...get().lists, [root]: { owner, list } } });
  },
}));

let nextOwner = 1;

/** Publish `list` (memoize it) for `root` while the calling panel is mounted. */
export function usePublishDiffList(root: string, list: DiffList | null) {
  const owner = useRef(0);
  if (!owner.current) owner.current = nextOwner++;
  useEffect(() => {
    useDiffLists.getState().put(root, owner.current, list);
  }, [root, list]);
  useEffect(() => () => useDiffLists.getState().put(root, owner.current, null), [root]);
}

export const useDiffList = (root: string): DiffList | null => useDiffLists((s) => s.lists[root]?.list ?? null);

export const entryKey = (group: DiffListEntry["group"], path: string) => `${group}\0${path}`;

/** The entry showing `t` (same source, path and, for commits, the same diff). */
export function findEntry(list: DiffList | null, t: DiffTarget): DiffListEntry | null {
  if (!list) return null;
  return (
    list.entries.find(
      (e) =>
        e.target.source === t.source &&
        e.target.path === t.path &&
        (t.source !== "commit" || (e.target.sha === t.sha && (e.target.parent ?? null) === (t.parent ?? null))),
    ) ?? null
  );
}
