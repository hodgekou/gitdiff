// Worktree helpers (pure: no React / Tauri, unit-tested in worktree.test.ts).
//
// Model: every worktree of a repository is opened as its own tab. Tabs whose repos share one git
// common dir form a "family"; consecutive tabs of one family are shown as a group in the tab bar.

/** The fields of RepoInfo / WorktreeInfo these helpers need (kept structural so tests need no api types). */
export interface FamilyInfo { root: string; gitDir?: string; commonDir?: string; mainRoot?: string | null }
export interface WorktreeLike { path: string; head: string | null; branch: string | null; prunable: boolean; isCurrent: boolean }

/** Paths compare without trailing separators (git prints none; a typed path may have one). */
export function normPath(p: string): string {
  const t = p.replace(/[\\/]+$/, "");
  return t || p;
}
/**
 * Windows paths (drive letter or UNC) compare without regard to separator style or case: git
 * prints `C:/x`, the OS `C:\x`, for the same folder.
 */
const pathKey = (p: string) => {
  const t = normPath(p);
  return /^[A-Za-z]:[\\/]|^\\\\/.test(t) ? t.replace(/\//g, "\\").toLowerCase() : t;
};
export const samePath = (a: string, b: string) => pathKey(a) === pathKey(b);

/** Last path component (either separator). */
export function baseName(p: string): string {
  const t = normPath(p);
  const i = Math.max(t.lastIndexOf("/"), t.lastIndexOf("\\"));
  return i < 0 ? t : t.slice(i + 1);
}

/** Parent directory, keeping the path's own separator style; "" when there is none. */
export function dirName(p: string): string {
  const t = normPath(p);
  const i = Math.max(t.lastIndexOf("/"), t.lastIndexOf("\\"));
  if (i < 0) return "";
  // keep the root itself ("/" or "C:\")
  return i === 0 || /^[A-Za-z]:$/.test(t.slice(0, i)) ? t.slice(0, i + 1) : t.slice(0, i);
}

const sepOf = (p: string) => (p.includes("\\") && !p.includes("/") ? "\\" : "/");

/** What identifies the repository a worktree belongs to: its shared git dir (falls back for older backends). */
export function familyKey(info: FamilyInfo): string {
  return normPath(info.commonDir || info.gitDir || info.root);
}

/** Name of the repository a family belongs to: the main worktree's folder name. */
export function familyName(info: FamilyInfo): string {
  if (info.mainRoot) return baseName(info.mainRoot);
  const common = info.commonDir || info.gitDir || "";
  // "<main>/.git" → "<main>"; a bare repo's common dir is the repo folder itself ("x.git")
  if (common && baseName(common) === ".git") return baseName(dirName(common));
  return baseName(common || info.root);
}

/** True when the repo is a linked worktree (its own git dir is not the shared one). */
export function isLinked(info: FamilyInfo): boolean {
  return !!info.commonDir && !!info.gitDir && !samePath(info.commonDir, info.gitDir);
}

export interface TabRun { key: string; roots: string[] }
/**
 * Consecutive tabs of one family. The tab order stays the user's (drag & drop); a family split by a
 * drag simply shows as two runs.
 */
export function tabRuns(tabs: readonly string[], keyOf: (root: string) => string): TabRun[] {
  const runs: TabRun[] = [];
  for (const root of tabs) {
    const key = keyOf(root);
    const last = runs[runs.length - 1];
    if (last && last.key === key) last.roots.push(root);
    else runs.push({ key, roots: [root] });
  }
  return runs;
}

/** How many family colours the tab strip has (styles: `[data-hue]` in toolbar.css). */
export const FAMILY_HUES = 6;

/**
 * One colour slot per repository, for the tab strip. A repository keeps its slot across sessions
 * (it comes from its key); two repositories open at once only share a slot when there are more of
 * them than slots. `keys` is in tab order, repeats allowed.
 */
export function familyHues(keys: readonly string[], slots = FAMILY_HUES): Record<string, number> {
  const out: Record<string, number> = {};
  const taken = new Set<number>();
  for (const key of keys) {
    if (key in out) continue;
    let h = 0;
    for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
    let slot = h % slots;
    if (taken.size < slots) while (taken.has(slot)) slot = (slot + 1) % slots;
    taken.add(slot);
    out[key] = slot;
  }
  return out;
}

/**
 * Where a newly opened tab goes: right after the active tab when both are one family, else after the
 * family's last open tab, else at the end.
 */
export function insertNearFamily(tabs: readonly string[], root: string, active: string | null, keyOf: (root: string) => string): string[] {
  if (tabs.includes(root)) return [...tabs];
  const key = keyOf(root);
  let at = -1;
  if (active && tabs.includes(active) && keyOf(active) === key) at = tabs.indexOf(active);
  else for (let i = tabs.length - 1; i >= 0; i--) if (keyOf(tabs[i]) === key) { at = i; break; }
  if (at < 0) return [...tabs, root];
  return [...tabs.slice(0, at + 1), root, ...tabs.slice(at + 1)];
}

/** Folder name for a branch's worktree: path separators and characters Windows rejects become "-". */
export function worktreeDirName(branch: string): string {
  const s = branch.trim().replace(/[\\/:*?"<>|\s]+/g, "-").replace(/^[-.]+|[-.]+$/g, "");
  return s || "worktree";
}

/** Default location of a new worktree: a sibling folder of the main worktree, "<repo>.worktrees/<branch>". */
export function defaultWorktreePath(mainRoot: string, branch: string): string {
  const main = normPath(mainRoot);
  return `${main}.worktrees${sepOf(main)}${worktreeDirName(branch)}`;
}

/** Worktrees by the commit they have checked out (graph chips). */
export function worktreesByHead<T extends WorktreeLike>(list: readonly T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const w of list) {
    if (!w.head) continue;
    const cur = out.get(w.head);
    if (cur) cur.push(w);
    else out.set(w.head, [w]);
  }
  // live worktrees first, so a missing one never hides a usable one behind a "+N"
  for (const l of out.values()) l.sort((a, b) => Number(a.prunable) - Number(b.prunable));
  return out;
}

/** The other (existing) worktree that has `branch` checked out, if any: git refuses a second checkout. */
export function branchOwner<T extends WorktreeLike>(list: readonly T[], branch: string): T | null {
  return list.find((w) => w.branch === branch && !w.isCurrent && !w.prunable) ?? null;
}

/** git's refusal to remove a worktree with local changes (needs --force), in any of its wordings. */
export function isDirtyRemoveError(text: string): boolean {
  const t = text.toLowerCase();
  return t.includes("contains modified or untracked files") || t.includes("use --force to delete") || t.includes("is dirty");
}
/** git's refusal to remove / move a locked worktree. */
export function isLockedError(text: string): boolean {
  return /\blocked\b/.test(text.toLowerCase());
}

export const GRAPH_COLUMNS = ["worktree", "ref", "graph", "message", "author", "date", "sha"] as const;
export type GraphColumn = (typeof GRAPH_COLUMNS)[number];

/** Stored hidden-column list → a valid one: known keys only, and never every column. */
export function cleanHiddenColumns(v: unknown): GraphColumn[] {
  if (!Array.isArray(v)) return [];
  const out = GRAPH_COLUMNS.filter((k) => v.includes(k));
  return out.length >= GRAPH_COLUMNS.length ? [] : out;
}

/** Toggle one column; the last visible column cannot be hidden (returns the list unchanged). */
export function toggleHiddenColumn(hidden: readonly GraphColumn[], col: GraphColumn): GraphColumn[] {
  if (hidden.includes(col)) return hidden.filter((k) => k !== col);
  if (hidden.length >= GRAPH_COLUMNS.length - 1) return [...hidden];
  return GRAPH_COLUMNS.filter((k) => k === col || hidden.includes(k));
}
