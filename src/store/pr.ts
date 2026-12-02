// Pull Requests state per repository: fetched PR list, local git diff cache,
// per-PR filter state, viewed files, commit scope, and PR Info drawer toggle.
import { create } from "zustand";
import { errMsg, git } from "../api/git";
import { prApi, type PrFileChange, type PrLocalDiff, type PrRemote, type PullRequest } from "../api/pr";
import {
  initialFilterState,
  matchesPrFilter,
  remotesConfigSignature,
  type PrFilterConfig,
  type PrFilterState,
} from "../lib/prFilter";
import { defaultWorktreePath } from "../lib/worktree";
import { useRepos, type DiffTarget } from "./repo";
import { trackGlobalGitOp } from "./ops";
import { settings } from "./settings";
import { toast } from "../components/ui";
import { m } from "../i18n/locales/pr";

export type LoadPrsOptions = boolean | { force?: boolean; silent?: boolean };

export interface RepoPrState {
  loading: boolean;
  refreshing: boolean;
  loaded: boolean;
  lastLoadedAt: number | null;
  checkedRemotesSig: string | null;
  remote: PrRemote | null;
  source: "gh" | "api" | "none";
  prs: PullRequest[];
  error: string | null;
  /** number -> fetched local git diff */
  diffs: Record<number, PrLocalDiff>;
  /** number -> base branch name `diffs[number]` was computed against */
  fetchedBaseRef: Record<number, string>;
  /** number -> fetch currently running */
  fetching: Record<number, boolean>;
  /** number -> fetch error */
  fetchError: Record<number, string | null>;
  /** number -> current filter state (seeded from Global or Project config) */
  filters: Record<number, PrFilterState>;
  /** `${number}\0${path}` -> viewed */
  viewed: Record<string, boolean>;
  /** number -> selected commit sha (null = all commits in PR) */
  commitScope: Record<number, string | null>;
  /** `${sha}` -> files touched by that single commit */
  commitFiles: Record<string, PrFileChange[]>;
  /** whether the PR Info overlay drawer is expanded */
  infoOpen: boolean;
}

function emptyRepoPr(): RepoPrState {
  return {
    loading: false,
    refreshing: false,
    loaded: false,
    lastLoadedAt: null,
    checkedRemotesSig: null,
    remote: null,
    source: "none",
    prs: [],
    error: null,
    diffs: {},
    fetchedBaseRef: {},
    fetching: {},
    fetchError: {},
    filters: {},
    viewed: {},
    commitScope: {},
    commitFiles: {},
    infoOpen: false,
  };
}

export function activePrFilterConfig(root: string): { config: PrFilterConfig; isProject: boolean } {
  const s = settings();
  const proj = s.prFilterProjects[root];
  if (proj) return { config: proj, isProject: true };
  return { config: s.prFilterGlobal, isProject: false };
}

export function prFileDiffTarget(
  diff: PrLocalDiff,
  file: PrFileChange,
  commitSha: string | null,
): DiffTarget {
  if (commitSha) {
    const commit = diff.commits.find((c) => c.sha === commitSha);
    return {
      source: "commit",
      path: file.path,
      oldPath: file.oldPath,
      status: file.status,
      sha: commitSha,
      parent: commit?.parentSha ?? null,
    };
  }
  return {
    source: "commit",
    path: file.path,
    oldPath: file.oldPath,
    status: file.status,
    sha: diff.headSha,
    parent: diff.baseSha,
  };
}

interface PrStore {
  byRepo: Record<string, RepoPrState>;

  loadPrs: (root: string, opts?: LoadPrsOptions) => Promise<void>;
  openPr: (root: string, pr: PullRequest) => Promise<void>;
  fetchPr: (root: string, pr: PullRequest, silent?: boolean) => Promise<PrLocalDiff | null>;
  setFilter: (root: string, number: number, next: PrFilterState) => void;
  resetFilter: (root: string, number: number) => void;
  reapplyFilterDefaults: (root: string) => void;
  toggleViewed: (root: string, number: number, path: string) => void;
  setCommitScope: (root: string, number: number, sha: string | null) => Promise<void>;
  setInfoOpen: (root: string, open: boolean) => void;
  openPrFile: (root: string, number: number, file: PrFileChange) => void;
  checkoutPrWorktree: (root: string, pr: PullRequest) => Promise<void>;
  checkoutPrBranch: (root: string, pr: PullRequest) => Promise<void>;
}

function patchRepo(
  state: PrStore,
  root: string,
  fn: (cur: RepoPrState) => RepoPrState,
): Partial<PrStore> {
  const cur = state.byRepo[root] ?? emptyRepoPr();
  return { byRepo: { ...state.byRepo, [root]: fn(cur) } };
}

/** Per-repo in-flight PR list requests so background & manual refreshes coalesce cleanly. */
const listInFlight = new Map<string, Promise<void>>();

export const usePrStore = create<PrStore>((set, get) => ({
  byRepo: {},

  loadPrs: async (root, opts = false) => {
    const force = typeof opts === "boolean" ? opts : !!opts?.force;
    const silent = typeof opts === "boolean" ? false : !!opts?.silent;

    const existingFlight = listInFlight.get(root);
    if (existingFlight) {
      if (!silent) {
        set((s) => patchRepo(s, root, (r) => ({ ...r, loading: true })));
      }
      return existingFlight;
    }

    const cur = get().byRepo[root];
    if (cur?.loaded && !force) return;

    set((s) =>
      patchRepo(s, root, (r) =>
        silent
          ? { ...r, refreshing: true }
          : { ...r, loading: true, error: null },
      ),
    );

    const run = (async () => {
      const remotesSig = remotesConfigSignature(useRepos.getState().repos[root]?.state?.remotes);
      let result: Partial<RepoPrState>;
      let threw = false;
      try {
        result = await prApi.list(root, "all");
      } catch (e) {
        result = { error: errMsg(e) };
        threw = true;
      }
      set((s) => patchRepo(s, root, (r) => {
        const hasData = r.prs.length > 0 || r.source !== "none";
        const failed = !result.source || (result.source === "none" && result.remote != null);
        return {
          ...r,
          ...(silent && hasData && failed ? {} : result),
          loading: false,
          refreshing: false,
          loaded: true,
          lastLoadedAt: Date.now(),
          // A thrown call never inspected the remotes; leave it unset so the auto-check retries.
          checkedRemotesSig: threw ? null : remotesSig,
        };
      }));
    })().finally(() => {
      if (listInFlight.get(root) === run) listInFlight.delete(root);
    });

    listInFlight.set(root, run);
    return run;
  },

  fetchPr: async (root, pr, silent = false) => {
    const repoPr = get().byRepo[root] ?? emptyRepoPr();
    if (repoPr.fetching[pr.number]) return null;
    const remoteName = repoPr.remote?.remote ?? useRepos.getState().repos[root]?.state?.remotes[0] ?? "origin";
    set((s) =>
      patchRepo(s, root, (r) => ({
        ...r,
        fetching: { ...r.fetching, [pr.number]: true },
        fetchError: { ...r.fetchError, [pr.number]: null },
      })),
    );
    try {
      const latestPr = get().byRepo[root]?.prs.find((p) => p.number === pr.number) ?? pr;
      const fetchBaseRef = latestPr.baseRef || "main";
      const diff = await trackGlobalGitOp(`PR #${pr.number}`, () =>
        prApi.fetch(root, remoteName, pr.number, fetchBaseRef, latestPr.baseSha),
      );
      const prevScope = get().byRepo[root]?.commitScope[pr.number] ?? null;
      const scopeStillValid = !!prevScope && diff.commits.some((c) => c.sha === prevScope);
      const nextScope = scopeStillValid ? prevScope : null;

      set((s) =>
        patchRepo(s, root, (r) => {
          const filters = r.filters[pr.number]
            ? r.filters
            : { ...r.filters, [pr.number]: initialFilterState(activePrFilterConfig(root).config) };
          const prs = r.prs.some((p) => p.number === pr.number && p.headSha !== diff.headSha)
            ? r.prs.map((p) => (p.number === pr.number ? { ...p, headSha: diff.headSha } : p))
            : r.prs;
          return {
            ...r,
            prs,
            diffs: { ...r.diffs, [pr.number]: diff },
            fetchedBaseRef: { ...r.fetchedBaseRef, [pr.number]: fetchBaseRef },
            fetching: { ...r.fetching, [pr.number]: false },
            fetchError: { ...r.fetchError, [pr.number]: null },
            commitScope: { ...r.commitScope, [pr.number]: nextScope },
            filters,
          };
        }),
      );

      // Reconcile the open diff view when this PR is currently active (e.g. after a force-push).
      const repoState = useRepos.getState().repos[root];
      if (repoState?.selection?.kind === "pr" && repoState.selection.number === pr.number) {
        const curState = get().byRepo[root];
        const activeFiles = nextScope ? curState?.commitFiles[nextScope] ?? diff.files : diff.files;
        const fState = curState?.filters[pr.number] ?? initialFilterState(activePrFilterConfig(root).config);
        const { config } = activePrFilterConfig(root);
        const openPath = repoState.center.kind === "diff" ? repoState.center.target.path : null;
        const kept = openPath ? activeFiles.find((f) => f.path === openPath) : undefined;
        const nextFile =
          kept ?? activeFiles.find((f) => matchesPrFilter(f.path, fState, config.rules)) ?? activeFiles[0];
        if (nextFile) {
          useRepos.getState().openDiff(root, prFileDiffTarget(diff, nextFile, nextScope));
        } else {
          useRepos.getState().closeDiff(root);
        }
      }

      if (!silent) toast.info(m.t("fetchedToast", { n: pr.number, files: diff.files.length }));
      return diff;
    } catch (e) {
      const msg = errMsg(e);
      set((s) =>
        patchRepo(s, root, (r) => ({
          ...r,
          fetching: { ...r.fetching, [pr.number]: false },
          fetchError: { ...r.fetchError, [pr.number]: msg },
        })),
      );
      toast.error(m.t("fetchFailed", { error: msg }));
      return null;
    }
  },

  openPr: async (root, pr) => {
    // Select PR immediately and close any stale PR Info drawer.
    useRepos.getState().select(root, { kind: "pr", number: pr.number });
    set((s) =>
      patchRepo(s, root, (r) => ({
        ...r,
        infoOpen: false,
        filters: r.filters[pr.number]
          ? r.filters
          : { ...r.filters, [pr.number]: initialFilterState(activePrFilterConfig(root).config) },
      })),
    );

    const existing = get().byRepo[root]?.diffs[pr.number];
    const diff = existing ?? (await get().fetchPr(root, pr, true));
    if (!diff) return;

    // Make sure user is still on this PR before opening its first file diff.
    const sel = useRepos.getState().repos[root]?.selection;
    if (!sel || sel.kind !== "pr" || sel.number !== pr.number) return;

    const repoPr = get().byRepo[root];
    const scopeSha = repoPr?.commitScope[pr.number] ?? null;
    const files = scopeSha ? repoPr?.commitFiles[scopeSha] ?? diff.files : diff.files;
    const filterState = repoPr?.filters[pr.number] ?? initialFilterState(activePrFilterConfig(root).config);
    const { config } = activePrFilterConfig(root);
    const first = files.find((f) => matchesPrFilter(f.path, filterState, config.rules)) ?? files[0];
    if (first) {
      useRepos.getState().openDiff(root, prFileDiffTarget(diff, first, scopeSha));
    }
  },

  openPrFile: (root, number, file) => {
    const repoPr = get().byRepo[root];
    const diff = repoPr?.diffs[number];
    if (!diff) return;
    const scopeSha = repoPr?.commitScope[number] ?? null;
    set((s) => patchRepo(s, root, (r) => ({ ...r, infoOpen: false })));
    useRepos.getState().openDiff(root, prFileDiffTarget(diff, file, scopeSha));
  },

  setFilter: (root, number, next) => {
    set((s) =>
      patchRepo(s, root, (r) => ({
        ...r,
        filters: { ...r.filters, [number]: next },
      })),
    );
  },

  resetFilter: (root, number) => {
    set((s) =>
      patchRepo(s, root, (r) => ({
        ...r,
        filters: { ...r.filters, [number]: { role: {}, ext: {}, glob: "" } },
      })),
    );
  },

  reapplyFilterDefaults: (root) => {
    const def = initialFilterState(activePrFilterConfig(root).config);
    set((s) =>
      patchRepo(s, root, (r) => {
        const filters: Record<number, PrFilterState> = {};
        for (const key of Object.keys(r.filters)) {
          filters[Number(key)] = {
            role: { ...def.role },
            ext: { ...def.ext },
            glob: def.glob,
          };
        }
        return { ...r, filters };
      }),
    );
  },

  toggleViewed: (root, number, path) => {
    const k = `${number}\0${path}`;
    set((s) =>
      patchRepo(s, root, (r) => ({
        ...r,
        viewed: { ...r.viewed, [k]: !r.viewed[k] },
      })),
    );
  },

  setCommitScope: async (root, number, sha) => {
    set((s) =>
      patchRepo(s, root, (r) => ({
        ...r,
        commitScope: { ...r.commitScope, [number]: sha },
        infoOpen: false,
      })),
    );
    const repoPr = get().byRepo[root];
    const diff = repoPr?.diffs[number];
    if (!diff) return;
    let files = diff.files;
    if (sha) {
      if (repoPr?.commitFiles[sha]) {
        files = repoPr.commitFiles[sha];
      } else {
        try {
          files = await prApi.commitFiles(root, sha);
          set((s) =>
            patchRepo(s, root, (r) => ({
              ...r,
              commitFiles: { ...r.commitFiles, [sha]: files },
            })),
          );
        } catch (e) {
          toast.error(errMsg(e));
          return;
        }
      }
    }
    const { config } = activePrFilterConfig(root);
    const fState = get().byRepo[root]?.filters[number] ?? { role: {}, ext: {}, glob: "" };
    const first = files.find((f) => matchesPrFilter(f.path, fState, config.rules)) ?? files[0];
    if (first) {
      useRepos.getState().openDiff(root, prFileDiffTarget(diff, first, sha));
    }
  },

  setInfoOpen: (root, open) => {
    set((s) => patchRepo(s, root, (r) => ({ ...r, infoOpen: open })));
  },

  checkoutPrWorktree: async (root, pr) => {
    const diff = get().byRepo[root]?.diffs[pr.number] ?? (await get().fetchPr(root, pr, true));
    if (!diff) return;
    const branch = `pr/${pr.number}`;
    const targetPath = defaultWorktreePath(root, `pr-${pr.number}`);
    try {
      const created = await git.action(root, {
        type: "worktreeAdd",
        path: targetPath,
        newBranch: branch,
        start: diff.headSha,
        detach: false,
      });
      toast.info(m.t("checkedOutWorktree", { path: created || targetPath }));
      await useRepos.getState().refreshState(root);
      await useRepos.getState().openRepo(created || targetPath);
    } catch (e) {
      toast.error(errMsg(e));
    }
  },

  checkoutPrBranch: async (root, pr) => {
    const diff = get().byRepo[root]?.diffs[pr.number] ?? (await get().fetchPr(root, pr, true));
    if (!diff) return;
    const branch = `pr/${pr.number}`;
    try {
      await git.action(root, {
        type: "createBranch",
        name: branch,
        start: diff.headSha,
        checkout: true,
      });
      toast.info(m.t("checkedOutBranch", { branch }));
      await useRepos.getState().refreshAll(root, true);
    } catch (e) {
      toast.error(errMsg(e));
    }
  },
}));
