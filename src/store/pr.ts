// Pull Requests state per repository: which GitHub repository is shown (a fork's parent or the fork, see
// lib/ghAccount.ts), the gh account it is read as, the fetched PR list, local git diff cache, per-PR filter state,
// viewed files, commit scope, and PR Info drawer toggle.
//
// Everything keyed by PR number belongs to the current target and account: switching either clears it and bumps
// the repository's generation, so a late answer for the old target is dropped instead of mixing #42 of the parent
// with #42 of the fork.
import { create } from "zustand";
import { errMsg, git } from "../api/git";
import type { GhError, GhErrorKind } from "../api/gh";
import {
  fetchPublicGithubPrs,
  prApi,
  type GhPrList,
  type PrContext,
  type PrFileChange,
  type PrLocalDiff,
  type PrRemote,
  type PullRequest,
  type RepoMeta,
} from "../api/pr";
import {
  anchorRemote,
  candidateOrder,
  GH_HOST,
  pickTarget,
  prBranchName,
  prTargets,
  prWorktreeName,
  repoKey,
  targetKey,
  unchecked,
  usableAccounts,
  type PrTarget,
  type PrTargetPref,
} from "../lib/ghAccount";
import { familyKey } from "../lib/worktree";
import { clearAccess, loadGh, recordAccess } from "./gh";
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

export type LoadPrsOptions = boolean | { force?: boolean; silent?: boolean; recheck?: boolean };

export interface RepoPrState {
  loading: boolean;
  refreshing: boolean;
  loaded: boolean;
  lastLoadedAt: number | null;
  checkedRemotesSig: string | null;
  /** the shown repository (`remote` = local remote fetching from it, "" when there is none); null = no GitHub remote */
  remote: PrRemote | null;
  /** gh = read through gh; api = anonymous public API (errorKind says why gh wasn't used); none = nothing read */
  source: "gh" | "api" | "none";
  prs: PullRequest[];
  error: string | null;
  errorKind: GhErrorKind | "noRemote" | null;
  /** open PRs were read, merged ones were not */
  mergedError: GhError | null;
  ctx: PrContext | null;
  /** parent + fork for a fork, else one */
  targets: PrTarget[];
  target: PrTarget | null;
  /** gh account the list was read as (null: gh's active account, or anonymous) */
  account: string | null;
  accountManual: boolean;
  /** auto choice moved here from this account (shown once) */
  switchedFrom: string | null;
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
    errorKind: null,
    mergedError: null,
    ctx: null,
    targets: [],
    target: null,
    account: null,
    accountManual: false,
    switchedFrom: null,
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
  /** show the parent's or the fork's pull requests */
  setTarget: (root: string, pref: PrTargetPref) => void;
  /** read this repository as `login` from now on; null = choose automatically again */
  setAccount: (root: string, login: string | null) => void;
  /** look for gh, its accounts and the repository again, check every account's access, then reload */
  recheck: (root: string) => Promise<void>;
  /** add the missing remote for the shown repository (a fork's parent), then reload */
  addTargetRemote: (root: string) => Promise<void>;
  dismissSwitched: (root: string) => void;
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

/** Bumped whenever a repository's target or account changes: answers started before are dropped. */
const generation = new Map<string, number>();
const genOf = (root: string) => generation.get(root) ?? 0;

/** GitHub's answer about an anchor repository (fork? of what?), for this app session. */
const metaCache = new Map<string, RepoMeta | null>();

const familyOf = (root: string) => {
  const info = useRepos.getState().repos[root]?.info;
  return info ? familyKey(info) : root;
};

const toRemote = (t: PrTarget | null): PrRemote | null =>
  t ? { remote: t.remote ?? "", owner: t.owner, repo: t.repo, host: GH_HOST } : null;

/** `bind`: the account automatic choice settled on, saved only if the answer is still current. */
type Resolved = Partial<RepoPrState> & { failed?: boolean; bind?: { key: string; login: string } };

function fromList(r: GhPrList, account: string | null): Resolved {
  if (r.error) {
    return { source: "none", prs: [], error: r.error.message, errorKind: r.error.kind, mergedError: null, account, failed: true };
  }
  return { source: "gh", prs: r.prs, error: null, errorKind: null, mergedError: r.mergedError, account };
}

/** Public repositories without gh: the anonymous REST API (no CI / reviews). */
async function anonymous(target: PrTarget, kind: GhErrorKind): Promise<Resolved> {
  try {
    const prs = await fetchPublicGithubPrs(target);
    return { source: "api", prs, error: null, errorKind: kind, mergedError: null, account: null };
  } catch (e) {
    return { source: "none", prs: [], error: errMsg(e), errorKind: kind, mergedError: null, account: null, failed: true };
  }
}

/** Which repository to show, as which account, and its pull requests. Never throws. */
async function resolvePrs(root: string, recheck: boolean): Promise<Resolved> {
  const ctx = await prApi.context(root);
  const anchor = anchorRemote(ctx);
  if (!ctx.remotes.length || !anchor) {
    return { ctx, targets: [], target: null, remote: null, prs: [], source: "none", error: m.t("noRemote"), errorKind: "noRemote" };
  }
  const gh = await loadGh(recheck);
  const usable = gh?.installed ? usableAccounts(gh.accounts) : [];
  if (gh?.installed && gh.error) {
    // gh is there but its account list could not be read (slow keychain): keep the repository's
    // account and parent/fork choice, ask as that account (gh's active one when none is bound) and
    // show what that says, rather than claiming nobody is signed in.
    const key = repoKey(anchor);
    const binding = gh.multiAccount ? (settings().ghAccounts[key] ?? null) : null;
    const targets = prTargets(ctx, metaCache.get(key) ?? null);
    const target = pickTarget(targets, settings().prTargets[familyOf(root)]) ?? targets[0];
    const login = binding?.login ?? null;
    const r = await prApi.list(target.owner, target.repo, login, "all");
    return { ctx, targets, target, remote: toRemote(target), accountManual: !!binding?.manual, switchedFrom: null, ...fromList(r, login) };
  }
  if (!gh?.installed || !usable.length) {
    const targets = prTargets(ctx, null);
    const target = targets[0];
    const kind: GhErrorKind = !gh?.installed
      ? "ghMissing"
      : gh.accounts.some((a) => a.host === GH_HOST)
        ? "tokenInvalid"
        : "notLoggedIn";
    return { ctx, targets, target, remote: toRemote(target), accountManual: false, ...(await anonymous(target, kind)) };
  }

  const key = repoKey(anchor);
  const binding = settings().ghAccounts[key] ?? null;
  const multi = gh.multiAccount;
  const manual = multi && !!binding?.manual;
  // The bound account as gh reports it now: missing (signed out) lets "auto" pick another one;
  // present but failing keeps it, so a broken sign-in is shown instead of silently replaced.
  const bound = binding ? gh.accounts.find((a) => a.host === GH_HOST && a.login.toLowerCase() === binding.login.toLowerCase()) : undefined;
  const boundBroken = multi && !!bound && bound.state !== "success" && !unchecked(bound);
  const rememberedLogin = bound ? bound.login.toLowerCase() : null;
  const order = (target: PrTarget) =>
    manual ? [binding!.login] : candidateOrder({ accounts: gh.accounts, remembered: bound ? binding!.login : null, ctx, target });

  // Fork or not: asked about the anchor, as the first account that can see it.
  if (recheck) metaCache.delete(key);
  if (!metaCache.has(key)) {
    const anchorTarget: PrTarget = { owner: anchor.owner, repo: anchor.repo, remote: anchor.name, role: "only" };
    // Same rule as the list below: another account is tried unless the remembered one failed for
    // a reason other than access, or GitHub can't be reached at all.
    for (const acc of multi ? order(anchorTarget) : [null]) {
      const r = await prApi.repoMeta(anchor.owner, anchor.repo, acc);
      if (r.meta) {
        metaCache.set(key, r.meta);
        break;
      }
      const kind = r.error?.kind;
      if (kind === "network" || (kind !== "noAccess" && acc?.toLowerCase() === rememberedLogin)) break;
    }
  }
  const targets = prTargets(ctx, metaCache.get(key) ?? null);
  const target = pickTarget(targets, settings().prTargets[familyOf(root)]);
  if (!target) return { ctx, targets, target: null, remote: null, prs: [], source: "none", error: m.t("noRemote"), errorKind: "noRemote" };
  const base: Resolved = { ctx, targets, target, remote: toRemote(target), accountManual: manual, switchedFrom: null };
  const tk = targetKey(target);

  if (!multi) {
    const active = usable.find((a) => a.active)?.login ?? null;
    return { ...base, ...fromList(await prApi.list(target.owner, target.repo, null, "all"), active) };
  }
  if (boundBroken) {
    const login = bound!.login;
    return { ...base, account: login, source: "none", prs: [], error: bound!.error ?? m.t("hintTokenInvalidTitle"), errorKind: "tokenInvalid", failed: true };
  }
  if (manual) {
    const login = binding!.login;
    if (!bound) {
      return { ...base, account: login, source: "none", prs: [], error: m.t("accountGone", { login }), errorKind: "accountMissing", failed: true };
    }
    const r = await prApi.list(target.owner, target.repo, login, "all");
    recordAccess(login, tk, r.error);
    return { ...base, ...fromList(r, login) };
  }

  // Automatic: the first account that can read the pull requests. The remembered account is kept
  // unless it has no access (an SSO, rate-limit or network failure is shown, not "fixed" by switching);
  // other candidates are only tried, and their failures reported when no account works.
  const remembered = rememberedLogin;
  let firstHard: Resolved | null = null;
  let last: Resolved | null = null;
  for (const login of order(target)) {
    const r = await prApi.list(target.owner, target.repo, login, "all");
    recordAccess(login, tk, r.error);
    if (!r.error) {
      const switchedFrom = binding && binding.login.toLowerCase() !== login.toLowerCase() ? binding.login : null;
      return { ...base, ...fromList(r, login), switchedFrom, bind: { key, login } };
    }
    const failed = fromList(r, login);
    if (r.error.kind !== "noAccess") {
      if (login.toLowerCase() === remembered || r.error.kind === "network") return { ...base, ...failed };
      firstHard ??= failed;
    }
    last ??= failed;
  }
  return { ...base, ...(firstHard ?? last ?? { source: "none", prs: [], error: m.t("noAccount"), errorKind: "notLoggedIn", failed: true }) };
}

/** Forget everything shown for the old target / account and drop answers still on the way. */
function resetForSwitch(root: string, target?: PrTarget) {
  generation.set(root, genOf(root) + 1);
  listInFlight.delete(root);
  usePrStore.setState((s) =>
    patchRepo(s, root, (r) => ({
      ...emptyRepoPr(),
      ctx: r.ctx,
      targets: r.targets,
      // the new choice shows at once, before its list arrives
      target: target ?? r.target,
      remote: toRemote(target ?? r.target),
      account: r.account,
      accountManual: r.accountManual,
      infoOpen: false,
    })),
  );
  const repos = useRepos.getState();
  if (repos.repos[root]?.selection?.kind === "pr") {
    repos.select(root, { kind: "wip" });
    repos.closeDiff(root);
  }
}

export const usePrStore = create<PrStore>((set, get) => ({
  byRepo: {},

  loadPrs: async (root, opts = false) => {
    const force = typeof opts === "boolean" ? opts : !!opts?.force;
    const silent = typeof opts === "boolean" ? false : !!opts?.silent;
    const recheck = typeof opts === "boolean" ? false : !!opts?.recheck;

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

    const gen = genOf(root);
    const run = (async () => {
      const remotesSig = remotesConfigSignature(useRepos.getState().repos[root]?.state?.remotes);
      let result: Resolved;
      let threw = false;
      try {
        result = await resolvePrs(root, recheck);
      } catch (e) {
        result = { error: errMsg(e), errorKind: "other", failed: true };
        threw = true;
      }
      if (genOf(root) !== gen) return; // the target or account changed meanwhile
      const { failed, bind, ...data } = result;
      // Save the automatic choice now that the answer is known to be current, never over a hand-picked account.
      if (bind && !settings().ghAccounts[bind.key]?.manual) settings().setGhAccount(bind.key, { login: bind.login, manual: false });
      const prev = get().byRepo[root];
      // The repository or account shown changed on its own (lookup now succeeds, remote re-pointed or removed,
      // automatic account switch): everything keyed by PR number belonged to the old one.
      const ident = (t: PrTarget | null | undefined, acc: string | null | undefined) =>
        t ? `${targetKey(t)}|${(acc ?? "").toLowerCase()}` : "";
      const moved = !!prev?.loaded && !threw && "target" in data && ident(prev.target, prev.account) !== ident(data.target, data.account);
      if (moved) {
        generation.set(root, genOf(root) + 1);
        const repos = useRepos.getState();
        if (repos.repos[root]?.selection?.kind === "pr") {
          repos.select(root, { kind: "wip" });
          repos.closeDiff(root);
        }
      }
      set((s) => patchRepo(s, root, (cur) => {
        const r = moved ? { ...emptyRepoPr(), infoOpen: false } : cur;
        const hasData = r.prs.length > 0 || r.source !== "none";
        // A background refresh that failed keeps what is on screen, unless it now points elsewhere.
        const keep = silent && hasData && !!failed && !moved;
        // Merged PRs couldn't be read this time: keep the ones already shown.
        if (!keep && data.prs && data.mergedError && !moved) {
          const have = new Set(data.prs.map((p) => p.number));
          data.prs = [...data.prs, ...r.prs.filter((p) => (p.state === "merged" || p.state === "closed") && !have.has(p.number))];
        }
        return {
          ...r,
          ...(keep ? {} : data),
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

  setTarget: (root, pref) => {
    const r = get().byRepo[root];
    const next = r?.targets.find((t) => t.role === pref);
    if (!next || r?.target?.role === pref) return;
    settings().setPrTarget(familyOf(root), pref);
    resetForSwitch(root, next);
    void get().loadPrs(root, { force: true });
  },

  setAccount: (root, login) => {
    const r = get().byRepo[root];
    const anchor = r?.ctx ? anchorRemote(r.ctx) : null;
    if (!anchor) return;
    const key = repoKey(anchor);
    const cur = settings().ghAccounts[key];
    if (login) settings().setGhAccount(key, { login, manual: true });
    else if (cur) settings().setGhAccount(key, { login: cur.login, manual: false });
    resetForSwitch(root);
    void get().loadPrs(root, { force: true });
  },

  recheck: async (root) => {
    clearAccess();
    resetForSwitch(root);
    await get().loadPrs(root, { force: true, recheck: true });
    // Fill in the account menu: which signed-in accounts can read the shown repository.
    const r = get().byRepo[root];
    const status = await loadGh();
    if (!r?.target || !status?.multiAccount) return;
    const target = r.target;
    await Promise.all(
      usableAccounts(status.accounts).map(async (a) => {
        try {
          recordAccess(a.login, targetKey(target), await prApi.probe(target.owner, target.repo, a.login));
        } catch {
          /* leave unchecked */
        }
      }),
    );
  },

  addTargetRemote: async (root) => {
    const r = get().byRepo[root];
    const anchor = r?.ctx ? anchorRemote(r.ctx) : null;
    if (!r?.target || r.target.remote || !anchor) return;
    try {
      const name = await prApi.addRemote(root, r.target.owner, r.target.repo, anchor.name, r.account);
      toast.info(m.t("remoteAdded", { name }));
      await useRepos.getState().refreshState(root);
      // a refresh started before the remote existed would still say it is missing: drop it
      generation.set(root, genOf(root) + 1);
      listInFlight.delete(root);
      await get().loadPrs(root, { force: true, silent: true });
    } catch (e) {
      toast.error(errMsg(e));
    }
  },

  dismissSwitched: (root) => set((s) => patchRepo(s, root, (r) => ({ ...r, switchedFrom: null }))),

  fetchPr: async (root, pr, silent = false) => {
    const repoPr = get().byRepo[root] ?? emptyRepoPr();
    if (repoPr.fetching[pr.number]) return null;
    const target = repoPr.remote;
    if (!target?.remote) {
      const msg = target ? m.t("needRemote", { repo: `${target.owner}/${target.repo}` }) : m.t("noRemote");
      set((s) => patchRepo(s, root, (r) => ({ ...r, fetchError: { ...r.fetchError, [pr.number]: msg } })));
      if (!silent) toast.error(msg);
      return null;
    }
    const gen = genOf(root);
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
        prApi.fetch(root, target, pr.number, fetchBaseRef, latestPr.baseSha),
      );
      if (genOf(root) !== gen) return null; // another repository's #N by now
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
      if (genOf(root) !== gen) return null;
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

    const gen = genOf(root);
    const existing = get().byRepo[root]?.diffs[pr.number];
    const diff = existing ?? (await get().fetchPr(root, pr, true));
    if (!diff || genOf(root) !== gen) return;

    // The user may have moved on while the diff was fetched.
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
    const gen = genOf(root);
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
          if (genOf(root) !== gen) return;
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
    // Still looking at this PR and this commit?
    const sel = useRepos.getState().repos[root]?.selection;
    if (genOf(root) !== gen || sel?.kind !== "pr" || sel.number !== number || (get().byRepo[root]?.commitScope[number] ?? null) !== sha) return;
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
    const gen = genOf(root);
    const target = get().byRepo[root]?.target ?? null;
    const diff = get().byRepo[root]?.diffs[pr.number] ?? (await get().fetchPr(root, pr, true));
    if (!diff || genOf(root) !== gen) return;
    const branch = prBranchName(target, pr.number);
    const targetPath = defaultWorktreePath(root, prWorktreeName(target, pr.number));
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
    const gen = genOf(root);
    const target = get().byRepo[root]?.target ?? null;
    const diff = get().byRepo[root]?.diffs[pr.number] ?? (await get().fetchPr(root, pr, true));
    if (!diff || genOf(root) !== gen) return;
    const branch = prBranchName(target, pr.number);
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
