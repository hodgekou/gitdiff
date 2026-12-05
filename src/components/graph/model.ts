// Data shaping for the commit graph: synthetic rows (WIP / stash), ref pills, search.
import type { Commit, RefInfo, StashInfo, WorkStatus } from "../../api/git";
import type { Selection } from "../../store/repo";
import type { GraphNode } from "../../lib/graph";

export type GraphItem =
  | { kind: "wip"; key: string; node: GraphNode }
  | { kind: "stash"; key: string; node: GraphNode; stash: StashInfo }
  | { kind: "commit"; key: string; node: GraphNode; commit: Commit };

export const WIP_KEY = "wip";
export const stashKey = (sha: string) => `stash:${sha}`;

/** Key of the row a selection points at. */
export function selectionKey(sel: Selection): string | null {
  if (!sel || sel.kind === "pr" || sel.kind === "compare") return null;
  if (sel.kind === "wip") return WIP_KEY;
  if (sel.kind === "stash") return stashKey(sel.sha);
  return sel.sha;
}

const changeCounts = new WeakMap<WorkStatus, number>();

/**
 * Number of distinct changed paths in the working tree (staged, unstaged, conflicted).
 * Memoized per status object: callers run it on every store update / render.
 */
export function changeCount(status: WorkStatus | null): number {
  if (!status) return 0;
  const hit = changeCounts.get(status);
  if (hit !== undefined) return hit;
  const paths = new Set<string>();
  for (const f of status.staged) paths.add(f.path);
  for (const f of status.unstaged) paths.add(f.path);
  for (const c of status.conflicted) paths.add(c.path);
  changeCounts.set(status, paths.size);
  return paths.size;
}

/**
 * Rows in display order: WIP on top (if any changes), then commits, with each stash placed
 * right above its base commit (stashes whose base isn't loaded are skipped).
 */
export function buildItems(
  commits: Commit[],
  stashes: StashInfo[],
  hasWip: boolean,
  headSha: string | null,
): GraphItem[] {
  const loaded = new Set<string>();
  for (const c of commits) loaded.add(c.sha);

  const stashesByBase = new Map<string, StashInfo[]>();
  for (const s of [...stashes].sort((a, b) => a.index - b.index)) {
    const base = s.parents[0];
    if (!base || !loaded.has(base)) continue;
    const list = stashesByBase.get(base);
    if (list) list.push(s);
    else stashesByBase.set(base, [s]);
  }

  const items: GraphItem[] = [];
  if (hasWip) {
    const parents = headSha && loaded.has(headSha) ? [headSha] : [];
    items.push({ kind: "wip", key: WIP_KEY, node: { sha: WIP_KEY, parents, dashed: true } });
  }
  for (const c of commits) {
    const st = stashesByBase.get(c.sha);
    if (st) {
      for (const s of st) {
        const key = stashKey(s.sha);
        items.push({ kind: "stash", key, stash: s, node: { sha: key, parents: [c.sha], dashed: true } });
      }
    }
    items.push({ kind: "commit", key: c.sha, commit: c, node: { sha: c.sha, parents: c.parents } });
  }
  return items;
}

// ---------------------------------------------------------------- refs

/** Refs of one commit that share a name (local "x" + remote "origin/x"), or a single tag. */
export interface RefGroup {
  key: string;
  label: string;
  local: RefInfo | null;
  remotes: RefInfo[];
  tag: RefInfo | null;
  isHead: boolean;
}

/** The ref a pill acts on (checkout / drag source): local, else remote, else tag. */
export const primaryRef = (g: RefGroup): RefInfo => (g.local ?? g.remotes[0] ?? g.tag)!;
/** The branch a pill represents as a drop target (local preferred). */
export const branchRef = (g: RefGroup): RefInfo | null => g.local ?? g.remotes[0] ?? null;
export const groupRefsList = (g: RefGroup): RefInfo[] =>
  [g.local, ...g.remotes, g.tag].filter((r): r is RefInfo => !!r);

const rank = (g: RefGroup) => (g.isHead ? 0 : g.local ? 1 : g.remotes.length ? 2 : 3);

/** sha -> ref groups, sorted HEAD branch, local, remote, tag. Hidden refs are dropped. */
export function groupRefs(refs: RefInfo[], hidden: ReadonlySet<string>): Map<string, RefGroup[]> {
  const bySha = new Map<string, Map<string, RefGroup>>();
  for (const r of refs) {
    if (hidden.has(r.full)) continue;
    let label = r.name;
    if (r.kind === "remote") {
      if (r.name.endsWith("/HEAD")) continue; // symbolic origin/HEAD
      if (r.remote && r.name.startsWith(r.remote + "/")) label = r.name.slice(r.remote.length + 1);
    }
    const key = r.kind === "tag" ? `tag:${r.name}` : `branch:${label}`;
    let groups = bySha.get(r.sha);
    if (!groups) bySha.set(r.sha, (groups = new Map()));
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { key, label, local: null, remotes: [], tag: null, isHead: false }));
    if (r.kind === "local") g.local = r;
    else if (r.kind === "remote") g.remotes.push(r);
    else g.tag = r;
    if (r.isHead) g.isHead = true;
  }
  const out = new Map<string, RefGroup[]>();
  for (const [sha, groups] of bySha) {
    out.set(sha, [...groups.values()].sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label)));
  }
  return out;
}

// ---------------------------------------------------------------- search

/** Case-insensitive match on subject / author / sha (stash: message). `q` must be lower-case. */
export function itemMatches(item: GraphItem, q: string): boolean {
  if (item.kind === "commit") {
    const c = item.commit;
    return c.subject.toLowerCase().includes(q) || c.author.toLowerCase().includes(q) || c.sha.includes(q);
  }
  if (item.kind === "stash") return item.stash.message.toLowerCase().includes(q) || item.stash.sha.includes(q);
  return false;
}
