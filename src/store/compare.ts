// Comparing two tags, read-only: both tags are fetched from the remote (e.g. GitHub), the commits and
// changed files between them are computed locally, and files open in the regular DiffView (so Zen
// mode works as for any diff). The right panel shows ComparePanel while the selection is
// { kind: "compare" }.
import { create } from "zustand";
import { compareApi, type TagCompare } from "../api/compare";
import { errMsg, type RefInfo } from "../api/git";
import type { PrFileChange } from "../api/pr";
import { compareRemote, defaultBase, orderPair, tagsNewestFirst } from "../lib/compare";
import { formatDay } from "../lib/format";
import { chooseDialog, toast } from "../components/ui";
import { useRepos, type DiffTarget } from "./repo";
import { trackGlobalGitOp } from "./ops";
import { m } from "../i18n/locales/compare";

export interface CompareState {
  base: string;
  head: string;
  /** remote the tags were fetched from; null = none configured */
  remote: string | null;
  data: TagCompare | null;
  loading: boolean;
  /** the last load failed; `data` (if any) is from an earlier load */
  error: string | null;
  /** which load this state belongs to: results of older ones are dropped */
  gen: number;
}

interface CompareStore {
  byRepo: Record<string, CompareState>;
  /** Select the comparison of `base` → `head`, fetch and compute it, and open its first file. */
  open: (root: string, base: string, head: string) => Promise<void>;
  /** Fetch and compute the current comparison again. */
  reload: (root: string) => Promise<void>;
  openFile: (root: string, file: PrFileChange) => void;
}

export function compareFileTarget(data: TagCompare, file: PrFileChange): DiffTarget {
  return { source: "commit", path: file.path, oldPath: file.oldPath, status: file.status, sha: data.headSha, parent: data.baseSha };
}

const isShown = (root: string, base: string, head: string) => {
  const sel = useRepos.getState().repos[root]?.selection;
  return sel?.kind === "compare" && sel.base === base && sel.head === head;
};

let nextGen = 1;

export const useCompareStore = create<CompareStore>((set, get) => {
  const isCurrent = (root: string, gen: number) => get().byRepo[root]?.gen === gen;
  const patch = (root: string, gen: number, p: Partial<CompareState>) =>
    set((s) => {
      const cur = s.byRepo[root];
      // a later load (this or another comparison, e.g. A, then B, then A again) replaced this one
      if (cur?.gen !== gen) return s;
      return { byRepo: { ...s.byRepo, [root]: { ...cur, ...p } } };
    });

  const load = async (root: string, base: string, head: string, openFirst: boolean) => {
    const cur = get().byRepo[root];
    if (cur?.loading && cur.base === base && cur.head === head) return;
    const remote = compareRemote(useRepos.getState().repos[root]?.state?.remotes ?? []);
    const gen = nextGen++;
    const same = cur?.base === base && cur.head === head;
    set((s) => ({
      byRepo: { ...s.byRepo, [root]: { base, head, remote, data: same ? cur.data : null, loading: true, error: null, gen } },
    }));
    try {
      const data = await trackGlobalGitOp(m.t("opLabel", { base, head }), () => compareApi.tags(root, remote, base, head));
      if (!isCurrent(root, gen)) return;
      patch(root, gen, { data, loading: false, error: null });
      if (data.fetchError && remote) toast.info(m.t("fetchFailed", { remote }));
      if (!isShown(root, base, head)) return;
      const repo = useRepos.getState().repos[root];
      const openPath = repo?.center.kind === "diff" ? repo.center.target.path : null;
      const next = (!openFirst && data.files.find((f) => f.path === openPath)) || data.files[0];
      if (next) useRepos.getState().openDiff(root, compareFileTarget(data, next));
      else useRepos.getState().closeDiff(root);
    } catch (e) {
      patch(root, gen, { loading: false, error: errMsg(e) });
    }
  };

  return {
    byRepo: {},
    open: async (root, base, head) => {
      // The diff open before (e.g. an unstaged file, with Stage buttons) must not stay in the center
      // while the comparison loads or after it fails.
      useRepos.getState().closeDiff(root);
      useRepos.getState().select(root, { kind: "compare", base, head });
      await load(root, base, head, true);
    },
    reload: async (root) => {
      const cur = get().byRepo[root];
      if (cur) await load(root, cur.base, cur.head, false);
    },
    openFile: (root, file) => {
      const data = get().byRepo[root]?.data;
      if (data) useRepos.getState().openDiff(root, compareFileTarget(data, file));
    },
  };
});

/** True when the repo has another tag to compare `ref` with. */
export function canCompareTag(root: string): boolean {
  return (useRepos.getState().repos[root]?.state?.refs.filter((r) => r.kind === "tag").length ?? 0) > 1;
}

/** Ask which tag to compare tag `ref` with, then open the comparison (older tag as the base). */
export async function compareTag(root: string, ref: RefInfo) {
  const state = useRepos.getState().repos[root]?.state;
  const tags = tagsNewestFirst((state?.refs ?? []).filter((r) => r.kind === "tag"));
  const others = tags.filter((t) => t.name !== ref.name);
  if (!others.length) return;
  const remote = compareRemote(state?.remotes ?? []);
  const picked = await chooseDialog({
    title: m.t("pickTitle", { tag: ref.name }),
    message: remote ? m.t("pickMsg", { tag: ref.name, remote }) : m.t("pickMsgLocal", { tag: ref.name }),
    choices: others.map((t) => ({ value: t.name, label: t.name, description: t.tagCreatedAt ? formatDay(t.tagCreatedAt) : undefined })),
    initialChoice: defaultBase(tags, ref.name) ?? undefined,
    okText: m.t("pickOk"),
  });
  if (!picked) return;
  const { base, head } = orderPair(tags, picked, ref.name);
  await useCompareStore.getState().open(root, base, head);
}
