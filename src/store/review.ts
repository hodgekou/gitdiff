// Line comments of each worktree (lib/review.ts), persisted to localStorage; plus the UI state shared by
// the diff rows and the comments drawer: the one open editor, unsaved drafts, the drawer, a jump request.
import { create } from "zustand";
import {
  CONTEXT,
  MAX_BODY,
  MAX_LINE,
  MAX_PER_ROOT,
  MAX_SNAP,
  exportReview,
  isSensitiveComment,
  parseReviewStore,
  rootKey,
  scopeKey,
  serializeReviewStore,
  type ReviewComment,
  type ReviewLineKind,
  type ReviewScope,
  type ReviewSide,
} from "../lib/review";
import type { DiffTarget } from "./repo";
import { useRepos } from "./repo";
import { usePrStore } from "./pr";
import { useCompareStore } from "./compare";
import { toast } from "../components/ui";
import { m as rm } from "../i18n/locales/review";

const KEY = "gitdiff.review.v1";

/** A line range being commented on (new comment) or a comment being edited (`id`). */
export interface ReviewEditor {
  root: string;
  scope: ReviewScope;
  path: string;
  oldPath: string | null;
  side: ReviewSide;
  kind: ReviewLineKind;
  start: number;
  end: number;
  snap: string[];
  before: string[];
  after: string[];
  /** editing an existing comment */
  id?: string;
}

export interface ReviewDraft {
  editor: ReviewEditor;
  text: string;
}

interface ReviewStore {
  /** rootKey -> comments, oldest first */
  byRoot: Record<string, ReviewComment[]>;
  editor: ReviewEditor | null;
  /** draftKey -> text kept by Esc (in memory only) */
  drafts: Record<string, ReviewDraft>;
  drawerOpen: boolean;
  /** the drawer lists the current scope(s) or every comment of the worktree */
  listAll: boolean;
  withCode: boolean;
  /** scroll the diff to this comment (`at`: when asked; an old request is ignored) */
  focus: { id: string; at: number } | null;
  /** the comments the last copy could not put on the clipboard (the drawer shows them to copy by hand) */
  failed: { root: string; ids: string[]; scopeOrder?: readonly string[] } | null;

  open: (e: ReviewEditor) => void;
  /** close the editor; `keep` = text to keep as a draft (empty: drop the draft) */
  close: (keep?: string) => void;
  save: (body: string) => void;
  remove: (root: string, ids: readonly string[]) => void;
  /** comments whose lines moved: their new line numbers */
  relocate: (root: string, moves: readonly { id: string; start: number; end: number }[]) => void;
  /** a worktree was removed */
  forgetRoot: (root: string) => void;
  setDrawer: (open: boolean) => void;
  set: (p: Partial<Pick<ReviewStore, "listAll" | "withCode" | "failed">>) => void;
  jump: (id: string) => void;
}

/** the stored comments; a store that loading changed (code of sensitive files dropped …) is written back */
let rewriteLoaded = false;
function load(): Record<string, ReviewComment[]> {
  try {
    const raw = localStorage.getItem(KEY);
    const roots = parseReviewStore(raw);
    rewriteLoaded = !!raw && serializeReviewStore(roots) !== raw;
    return roots;
  } catch {
    return {};
  }
}

/** Key of the draft of an editor: an existing comment, or a line range of a file in a scope. */
export function draftKey(e: Pick<ReviewEditor, "root" | "scope" | "path" | "side" | "start" | "end" | "id">): string {
  if (e.id) return `${rootKey(e.root)}\0edit\0${e.id}`;
  return [rootKey(e.root), scopeKey(e.scope), e.path, e.side, e.start, e.end].join("\0");
}

/**
 * Text typed into the open editor, by draftKey: the editor row can scroll out of the virtualized list and
 * be rendered again, and must not lose what was typed.
 */
export const liveText = new Map<string, string>();

let seq = 0;
const newId = () => `${Date.now().toString(36)}-${(++seq).toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const clip = (lines: readonly string[], max: number) => lines.slice(0, max).map((l) => l.slice(0, MAX_LINE));

export const useReview = create<ReviewStore>((set, get) => ({
  byRoot: load(),
  editor: null,
  drafts: {},
  drawerOpen: false,
  listAll: false,
  withCode: true,
  focus: null,
  failed: null,

  open: (e) => {
    const cur = get().editor;
    // the open editor becomes a draft: its typed text, else (not typed in since it was resumed) its draft
    if (cur) get().close(liveText.get(draftKey(cur)) ?? get().drafts[draftKey(cur)]?.text);
    set({ editor: e });
  },
  close: (keep) => {
    const e = get().editor;
    if (!e) return;
    const k = draftKey(e);
    liveText.delete(k);
    const { [k]: _old, ...rest } = get().drafts;
    const text = keep ?? "";
    const original = e.id ? (get().byRoot[rootKey(e.root)] ?? []).find((c) => c.id === e.id)?.body : "";
    const drafts = text.trim() && text !== original ? { ...rest, [k]: { editor: e, text } } : rest;
    set({ editor: null, drafts });
  },
  save: (body) => {
    const e = get().editor;
    const text = body.trim().slice(0, MAX_BODY);
    if (!e || !text) return;
    const rk = rootKey(e.root);
    const list = get().byRoot[rk] ?? [];
    if (!e.id && list.length >= MAX_PER_ROOT) {
      // never drop another comment to make room: the editor stays open with its text
      toast.error(rm.t("tooMany", { n: MAX_PER_ROOT }));
      return;
    }
    let next: ReviewComment[];
    if (e.id) next = list.map((c) => (c.id === e.id ? { ...c, body: text } : c));
    else {
      // a sensitive file (.env, keys …): only the place and the comment are kept, never its code
      const code = !isSensitiveComment({ path: e.path, oldPath: e.oldPath });
      const c: ReviewComment = {
        id: newId(),
        scope: e.scope,
        path: e.path,
        oldPath: e.oldPath && e.oldPath !== e.path ? e.oldPath : null,
        side: e.side,
        kind: e.side === "new" ? "new" : e.kind,
        start: e.start,
        end: e.end,
        snap: code ? clip(e.snap, MAX_SNAP) : [],
        before: code ? clip(e.before.slice(-CONTEXT), CONTEXT) : [],
        after: code ? clip(e.after, CONTEXT) : [],
        body: text,
        created: Date.now(),
      };
      next = [...list, c];
    }
    liveText.delete(draftKey(e));
    const { [draftKey(e)]: _old, ...drafts } = get().drafts;
    set({ byRoot: { ...get().byRoot, [rk]: next }, editor: null, drafts });
  },
  remove: (root, ids) => {
    const rk = rootKey(root);
    const gone = new Set(ids);
    const list = get().byRoot[rk] ?? [];
    const drafts = { ...get().drafts };
    for (const id of ids) delete drafts[`${rk}\0edit\0${id}`];
    const editor = get().editor;
    set({
      byRoot: { ...get().byRoot, [rk]: list.filter((c) => !gone.has(c.id)) },
      drafts,
      editor: editor?.id && gone.has(editor.id) ? null : editor,
    });
  },
  relocate: (root, moves) => {
    if (!moves.length) return;
    const rk = rootKey(root);
    const by = new Map(moves.map((x) => [x.id, x]));
    let changed = false;
    const list = (get().byRoot[rk] ?? []).map((c) => {
      const mv = by.get(c.id);
      if (!mv || (mv.start === c.start && mv.end === c.end)) return c;
      changed = true;
      return { ...c, start: mv.start, end: mv.end };
    });
    if (changed) set({ byRoot: { ...get().byRoot, [rk]: list } });
  },
  forgetRoot: (root) => {
    // comments, drafts, typed text and the open editor of the worktree: a new worktree at the same path
    // must not inherit any of them
    const rk = rootKey(root);
    const { [rk]: _old, ...rest } = get().byRoot;
    const mineKey = (k: string) => k.startsWith(rk + "\0");
    const drafts = Object.fromEntries(Object.entries(get().drafts).filter(([k]) => !mineKey(k)));
    for (const k of [...liveText.keys()]) if (mineKey(k)) liveText.delete(k);
    const editor = get().editor && rootKey(get().editor!.root) === rk ? null : get().editor;
    const failed = get().failed && rootKey(get().failed!.root) === rk ? null : get().failed;
    set({ byRoot: _old ? rest : get().byRoot, drafts, editor, failed });
  },
  setDrawer: (open) => set(open ? { drawerOpen: true } : { drawerOpen: false, failed: null }),
  set: (p) => set(p),
  jump: (id) => set({ focus: { id, at: Date.now() } }),
}));

const EMPTY: ReviewComment[] = [];
/** Comments of a worktree (stable empty array when none). */
export const useRootComments = (root: string) => useReview((s) => s.byRoot[rootKey(root)] ?? EMPTY);

/** the last write failed: said once (not on every edit), again after a write succeeded */
let saveFailed = false;
function save() {
  try {
    localStorage.setItem(KEY, serializeReviewStore(useReview.getState().byRoot));
    saveFailed = false;
  } catch {
    // storage unavailable or full: comments stay in memory (and are written again with the next change);
    // say so, since they would be gone after a restart
    if (!saveFailed) toast.error(rm.t("storeFailed"));
    saveFailed = true;
  }
}
let saveTimer: number | undefined;
let lastSaved = useReview.getState().byRoot;
useReview.subscribe((s) => {
  if (s.byRoot === lastSaved) return;
  lastSaved = s.byRoot;
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    saveTimer = undefined;
    save();
  }, 300);
});
if (rewriteLoaded) save();
function flush() {
  if (saveTimer === undefined) return;
  window.clearTimeout(saveTimer);
  saveTimer = undefined;
  save();
}
window.addEventListener("beforeunload", flush);
window.addEventListener("pagehide", flush);

/**
 * The scope a diff target belongs to. Commit targets are named after what the right panel shows: a pull
 * request or a tag comparison when that is the selection, else just the commit.
 */
export function scopeOfTarget(root: string, t: DiffTarget): ReviewScope {
  if (t.source === "unstaged" || t.source === "staged") return { kind: t.source };
  const scope: ReviewScope = { kind: "commit", sha: t.sha ?? "", parent: t.parent ?? null };
  const sel = useRepos.getState().repos[root]?.selection;
  if (sel?.kind === "pr") {
    const diff = usePrStore.getState().byRepo[root]?.diffs[sel.number];
    if (diff && diff.headSha === t.sha) scope.title = `PR #${sel.number}`;
  } else if (sel?.kind === "compare") {
    const cmp = useCompareStore.getState().byRepo[root];
    if (cmp?.data && cmp.data.headSha === t.sha) scope.title = `${cmp.base} → ${cmp.head}`;
  }
  return scope;
}

/** Repository name and branch for the export header. */
function repoInfo(root: string): { repo: string; branch: string | null } {
  const name = rootKey(root).split(/[\\/]/).pop() || root;
  return { repo: name, branch: useRepos.getState().repos[root]?.state?.head.branch ?? null };
}

/** The export text of `list` (the drawer's current options). */
export function reviewText(root: string, list: readonly ReviewComment[], scopeOrder?: readonly string[]): string {
  return exportReview(list, { ...repoInfo(root), withCode: useReview.getState().withCode, scopeOrder });
}

/**
 * Copy comments for an AI. Success is only reported once the clipboard took the text; when it didn't, the
 * drawer opens with the text shown and selected, to copy by hand.
 */
export async function copyReview(root: string, list: readonly ReviewComment[], scopeOrder?: readonly string[]): Promise<boolean> {
  if (!list.length) return false;
  const text = reviewText(root, list, scopeOrder);
  try {
    if (!navigator.clipboard) throw new Error("no clipboard");
    await navigator.clipboard.writeText(text);
    toast.ok(rm.t("copied", { n: list.length }));
    return true;
  } catch {
    useReview.setState({ drawerOpen: true, failed: { root, ids: list.map((c) => c.id), scopeOrder } });
    toast.error(rm.t("copyFailed"));
    return false;
  }
}
