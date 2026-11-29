// Open repositories (tabs) and their live data.
import { create } from "zustand";
import { git, errMsg, type Commit, type RepoInfo, type RepoState, type WorkStatus } from "../api/git";
import { accounts, type RepoBinding } from "../api/accounts";
import { flushSettings, settings, useSettings } from "./settings";
import { confirmDialog, toast } from "../components/ui";
import { m } from "../i18n/locales/ops";

/** What the center pane shows. */
export type CenterView = { kind: "graph" } | { kind: "diff"; target: DiffTarget };

/** A file whose diff is shown in the center pane. */
export interface DiffTarget {
  source: "unstaged" | "staged" | "commit";
  path: string;
  oldPath?: string | null;
  status: string; // A M D R ? ...
  /** commit source only */
  sha?: string;
  /** commit source only: parent sha; null = root commit; "EMPTY" = vs empty tree (stash untracked) */
  parent?: string | null;
}

export type Selection =
  | { kind: "wip" }
  | { kind: "commit"; sha: string }
  | { kind: "stash"; sha: string; index: number }
  | null;

export interface UndoEntry {
  label: string;
  undo: () => Promise<unknown>;
  redo: () => Promise<unknown>;
}

export interface RepoData {
  info: RepoInfo;
  state: RepoState | null;
  commits: Commit[];
  status: WorkStatus | null;
  logLimit: number;
  loading: boolean;
  selection: Selection;
  center: CenterView;
  terminalOpen: boolean;
  /** label of the running long operation (fetch/push/...) */
  busy: string | null;
  /** the running op is a network op that can be cancelled (git.cancelNetwork) */
  cancelable: boolean;
  undo: UndoEntry[];
  redo: UndoEntry[];
  search: string;
  /** bump to ask the graph to scroll the selected row into view */
  scrollToken: number;
  /** GitHub account binding: undefined = not loaded (or backend unavailable), null = unbound */
  binding: RepoBinding | null | undefined;
}

export interface OpenOpts {
  /** make it the active tab (default true) */
  activate?: boolean;
  /** restoring tabs at startup: failures are reported once by the caller, tab order follows `order` */
  boot?: boolean;
}
/** Why a repo could not be opened: not a repo / path gone, the user declined to trust it, or the trust check failed. */
export type OpenResult = { root: string } | { error: "resolve" | "declined" | "check" };

interface RepoStore {
  tabs: string[]; // repo roots, in tab order
  active: string | null; // null => welcome / new tab page
  repos: Record<string, RepoData>;
  /** saved tabs that could not be restored (path missing, check failed): kept for the next start */
  missing: string[];

  openRepo: (path: string, opts?: OpenOpts) => Promise<string | null>;
  openRepoDetailed: (path: string, opts?: OpenOpts) => Promise<OpenResult>;
  forgetMissing: (path: string) => void;
  closeTab: (root: string) => void;
  setActive: (root: string | null) => void;
  moveTab: (from: number, to: number) => void;

  patch: (root: string, p: Partial<RepoData>) => void;
  refreshState: (root: string) => Promise<void>;
  refreshLog: (root: string) => Promise<void>;
  refreshStatus: (root: string) => Promise<void>;
  refreshAll: (root: string) => Promise<void>;
  /** re-read the account binding (cheap: git config only); failures are silent */
  refreshBinding: (root: string) => Promise<RepoBinding | null | undefined>;
  loadMore: (root: string) => Promise<void>;

  select: (root: string, sel: Selection, scroll?: boolean) => void;
  openDiff: (root: string, target: DiffTarget) => void;
  closeDiff: (root: string) => void;
  toggleTerminal: (root: string, open?: boolean) => void;
  setSearch: (root: string, q: string) => void;
}

export const useRepos = create<RepoStore>((set, get) => ({
  tabs: [],
  active: null,
  repos: {},

  missing: [],

  openRepo: async (path, opts) => {
    const r = await get().openRepoDetailed(path, opts);
    return "root" in r ? r.root : null;
  },

  openRepoDetailed: async (path, opts = {}) => {
    const activate = opts.activate ?? true;
    let info: RepoInfo;
    try {
      // rev-parse only (no config-driven programs run): needed to know which repo to check
      info = await git.resolveRepo(path);
    } catch (e) {
      if (!opts.boot) toast.error(errMsg(e));
      return { error: "resolve" };
    }
    const root = info.root;
    if (!get().repos[root]) {
      // Trust gate: nothing else may run git in a repo before this (its config / hooks can run programs).
      const trust = await ensureTrusted(root);
      if (trust !== "ok") return { error: trust };
    }
    if (!get().repos[root]) {
      const data: RepoData = {
        info,
        state: null,
        commits: [],
        status: null,
        logLimit: settings().logLimit,
        loading: true,
        selection: { kind: "wip" },
        center: { kind: "graph" },
        terminalOpen: false,
        busy: null,
        cancelable: false,
        undo: [],
        redo: [],
        search: "",
        scrollToken: 0,
        binding: undefined,
      };
      set({ repos: { ...get().repos, [root]: data } });
      git.watchRepo(root, info.gitDir).catch(() => {});
    }
    const tabs = get().tabs.includes(root) ? get().tabs : insertOrdered(get().tabs, root, bootOrder);
    const missing = get().missing.filter((m) => m !== root && m !== path);
    set({ tabs, missing, ...(activate ? { active: root } : {}) });
    settings().addRecent(root);
    persistTabs();
    await get().refreshAll(root);
    get().patch(root, { loading: false });
    void get().refreshBinding(root);
    return { root };
  },

  forgetMissing: (path) => {
    set({ missing: get().missing.filter((m) => m !== path) });
    persistTabs();
  },

  closeTab: (root) => {
    forgetRefresh(root);
    const tabs = get().tabs.filter((t) => t !== root);
    const repos = { ...get().repos };
    delete repos[root];
    git.unwatchRepo(root).catch(() => {});
    const idx = get().tabs.indexOf(root);
    const active = get().active === root ? (tabs[Math.min(idx, tabs.length - 1)] ?? null) : get().active;
    set({ tabs, repos, active });
    persistTabs();
  },

  setActive: (root) => {
    set({ active: root });
    persistTabs();
  },

  moveTab: (from, to) => {
    const tabs = [...get().tabs];
    const [t] = tabs.splice(from, 1);
    tabs.splice(to, 0, t);
    set({ tabs });
    persistTabs();
  },

  patch: (root, p) => {
    const cur = get().repos[root];
    if (!cur) return;
    set({ repos: { ...get().repos, [root]: { ...cur, ...p } } });
  },

  refreshState: (root) =>
    singleFlight(root, "state", () => git.repoState(root), (state) => {
      const cur = get().repos[root];
      if (!cur || sameJson(root, "state", cur.state, state)) return;
      get().patch(root, { state });
    }),

  refreshLog: (root) =>
    singleFlight(
      root,
      "log",
      () => {
        // Read the inputs when the request actually starts (a trailing run sees the latest limit / hidden refs).
        const r = get().repos[root];
        if (!r) return Promise.resolve(null);
        const hidden = new Set(useSettings.getState().hiddenRefs[root] ?? []);
        let tips: string[] = [];
        if (hidden.size > 0 && r.state) {
          tips = r.state.refs.filter((x) => !hidden.has(x.full)).map((x) => x.full);
          if (r.state.head.sha) tips.push("HEAD");
        }
        return git.log(root, tips, r.logLimit);
      },
      (commits) => {
        const cur = get().repos[root];
        // Same commits in the same order: keep the old array so the graph layout isn't rebuilt.
        if (!cur || !commits || sameCommits(cur.commits, commits)) return;
        get().patch(root, { commits });
      },
    ),

  refreshStatus: (root) =>
    singleFlight(root, "status", () => git.status(root), (status) => {
      const cur = get().repos[root];
      if (!cur) return;
      if (!sameJson(root, "status", cur.status, status)) get().patch(root, { status });
      bumpStatusTick(root);
    }),

  refreshAll: async (root) => {
    await get().refreshState(root);
    await Promise.all([get().refreshLog(root), get().refreshStatus(root)]);
  },

  refreshBinding: async (root) => {
    if (!get().repos[root]) return undefined;
    const seq = (bindingSeq[root] = (bindingSeq[root] ?? 0) + 1);
    let binding: RepoBinding | null;
    try {
      binding = await accounts.binding(root);
    } catch {
      return get().repos[root]?.binding; // backend unavailable / git config unreadable: keep what we had
    }
    const cur = get().repos[root];
    // dropped: tab closed meanwhile, or a newer request already started
    if (!cur || bindingSeq[root] !== seq) return cur?.binding;
    if (JSON.stringify(cur.binding ?? null) !== JSON.stringify(binding) || cur.binding === undefined) get().patch(root, { binding });
    return binding;
  },

  loadMore: async (root) => {
    const r = get().repos[root];
    if (!r) return;
    get().patch(root, { logLimit: r.logLimit + settings().logLimit });
    await get().refreshLog(root);
  },

  select: (root, sel, scroll = false) => {
    const r = get().repos[root];
    if (!r) return;
    get().patch(root, { selection: sel, scrollToken: scroll ? r.scrollToken + 1 : r.scrollToken });
  },
  openDiff: (root, target) => get().patch(root, { center: { kind: "diff", target } }),
  closeDiff: (root) => get().patch(root, { center: { kind: "graph" } }),
  toggleTerminal: (root, open) => {
    const r = get().repos[root];
    if (r) get().patch(root, { terminalOpen: open ?? !r.terminalOpen });
  },
  setSearch: (root, q) => get().patch(root, { search: q }),
}));

/**
 * Bumped after every completed status refresh of a repo, even when the status itself is unchanged: file
 * contents (and so their diffs) change while every path keeps its status letter, e.g. after staging some
 * lines of an already partly staged file, or editing an already modified file. Working-tree views re-read
 * on it. Kept out of RepoData so an unchanged refresh doesn't re-render everything that reads the repo.
 */
export const useStatusTick = create<{ ticks: Record<string, number> }>(() => ({ ticks: {} }));
function bumpStatusTick(root: string) {
  const ticks = useStatusTick.getState().ticks;
  useStatusTick.setState({ ticks: { ...ticks, [root]: (ticks[root] ?? 0) + 1 } });
}

// ---------------------------------------------------------------- tabs / trust plumbing
/** Saved tab order while restoring tabs at startup (tabs resolve in any order but keep their places). */
let bootOrder: string[] = [];
export function setBootOrder(order: string[]) {
  bootOrder = order;
}

/** Insert `root` into `tabs` at its place in `order` (roots not in `order` go last). */
function insertOrdered(tabs: string[], root: string, order: string[]): string[] {
  const rank = (t: string) => {
    const i = order.indexOf(t);
    return i < 0 ? Infinity : i;
  };
  const r = rank(root);
  if (r === Infinity) return [...tabs, root];
  const at = tabs.findIndex((t) => rank(t) > r);
  return at < 0 ? [...tabs, root] : [...tabs.slice(0, at), root, ...tabs.slice(at)];
}

/** Persist open tabs (+ the ones that could not be restored, for the next start) and the active tab. */
function persistTabs() {
  const { tabs, missing, active } = useRepos.getState();
  useSettings.getState().set({ openTabs: [...tabs, ...missing.filter((m) => !tabs.includes(m))], activeTab: active });
}

/** In-flight trust checks per root (a repo opened twice at once asks once). */
const trustChecks = new Map<string, Promise<"ok" | "declined" | "check">>();

/**
 * The repo's own config / hooks can make git run arbitrary programs (core.fsmonitor, hooks, filters…).
 * Ask before running anything else in a repo that does, unless the user already trusted it.
 */
function ensureTrusted(root: string): Promise<"ok" | "declined" | "check"> {
  const running = trustChecks.get(root);
  if (running) return running;
  const p = (async (): Promise<"ok" | "declined" | "check"> => {
    let reasons: string[];
    try {
      reasons = await git.trustCheck(root);
    } catch (e) {
      toast.error(m.t("trustCheckFailed", { root, error: errMsg(e) }));
      return "check";
    }
    if (!Array.isArray(reasons) || reasons.length === 0) return "ok";
    if (settings().trustedRepos.includes(root)) return "ok";
    const ok = await confirmDialog({
      title: m.t("trustTitle"),
      message: m.t("trustMsg", { root, reasons: reasons.map((r) => `• ${r}`).join("\n") }),
      okText: m.t("trustOpen"),
      danger: true,
    });
    if (!ok) return "declined";
    settings().trustRepo(root, true);
    flushSettings();
    return "ok";
  })();
  trustChecks.set(root, p);
  void p.finally(() => trustChecks.delete(root));
  return p;
}

/** Data for the active tab (or null). */
export function useActiveRepo(): RepoData | null {
  return useRepos((s) => (s.active ? s.repos[s.active] ?? null : null));
}
export const repos = () => useRepos.getState();

// ---------------------------------------------------------------- refresh plumbing
type RefreshKind = "state" | "log" | "status";

/** One refresh kind of one repo: at most one request in flight, plus at most one trailing run. */
interface Flight {
  running: Promise<void> | null;
  /** requested again while running: run exactly once more afterwards */
  dirty: boolean;
  /** sequence number of the last request started / applied (drops out-of-order responses) */
  started: number;
  applied: number;
}
const flights = new Map<string, Record<RefreshKind, Flight>>();
const newFlight = (): Flight => ({ running: null, dirty: false, started: 0, applied: 0 });

function flightOf(root: string, kind: RefreshKind): Flight {
  let f = flights.get(root);
  if (!f) flights.set(root, (f = { state: newFlight(), log: newFlight(), status: newFlight() }));
  return f[kind];
}

/**
 * Per-repo single-flight with a dirty flag. Calls made while a request is in flight coalesce into one
 * trailing request; the returned promise resolves once the data is at least as new as the call.
 * Responses that are older than an already applied one, or that belong to a closed (or closed and
 * reopened) tab, are dropped.
 */
function singleFlight<T>(root: string, kind: RefreshKind, fetch: () => Promise<T>, apply: (v: T) => void): Promise<void> {
  const f = flightOf(root, kind);
  if (f.running) {
    f.dirty = true;
    return f.running;
  }
  const live = () => flights.get(root)?.[kind] === f;
  const loop = async () => {
    try {
      do {
        f.dirty = false;
        const seq = ++f.started;
        try {
          const v = await fetch();
          if (!live() || seq <= f.applied) continue;
          f.applied = seq;
          apply(v);
        } catch (e) {
          if (live() && useRepos.getState().repos[root]) refreshError(errMsg(e));
        }
      } while (f.dirty && live());
    } finally {
      f.running = null;
    }
  };
  f.running = loop();
  return f.running;
}

/** Sequence number of the last binding request per repo (drops out-of-order responses). */
const bindingSeq: Record<string, number> = {};

/** Drop refresh bookkeeping of a closed tab (in-flight responses are then ignored). */
function forgetRefresh(root: string) {
  flights.delete(root);
  delete bindingSeq[root];
  jsonCache.delete(root);
  const { [root]: _gone, ...ticks } = useStatusTick.getState().ticks;
  useStatusTick.setState({ ticks });
  window.clearTimeout(refreshTimers[root]);
  delete refreshTimers[root];
  delete pending[root];
}

/** A refresh storm that keeps failing (repo deleted, git missing) must not flood the toasts. */
let lastErr = { text: "", at: 0 };
function refreshError(text: string) {
  const now = Date.now();
  if (text === lastErr.text && now - lastErr.at < 5000) return;
  lastErr = { text, at: now };
  toast.error(text);
}

function sameCommits(a: Commit[], b: Commit[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  // A commit is immutable per sha, so equal shas in equal order mean equal data.
  for (let i = 0; i < a.length; i++) if (a[i].sha !== b[i].sha) return false;
  return true;
}

/** JSON of the last applied value per repo/kind, so the current value isn't re-serialised on every refresh. */
const jsonCache = new Map<string, Partial<Record<RefreshKind, { ref: unknown; json: string }>>>();
function sameJson(root: string, kind: RefreshKind, cur: unknown, next: unknown): boolean {
  let byKind = jsonCache.get(root);
  if (!byKind) jsonCache.set(root, (byKind = {}));
  const cached = byKind[kind];
  const curJson = cached && cached.ref === cur ? cached.json : JSON.stringify(cur ?? null);
  const nextJson = JSON.stringify(next ?? null);
  const same = curJson === nextJson;
  byKind[kind] = same ? { ref: cur, json: curJson } : { ref: next, json: nextJson };
  return same;
}

// ---------------------------------------------------------------- live refresh
const refreshTimers: Record<string, number> = {};
const pending: Record<string, { refs: boolean; worktree: boolean }> = {};
/** Coalesce refresh requests coming from the fs watcher (debounce; the refreshes themselves are single-flight). */
export function scheduleRefresh(root: string, refs: boolean, worktree: boolean) {
  if (!useRepos.getState().repos[root]) return;
  const p = pending[root] ?? { refs: false, worktree: false };
  pending[root] = { refs: p.refs || refs, worktree: p.worktree || worktree };
  window.clearTimeout(refreshTimers[root]);
  refreshTimers[root] = window.setTimeout(async () => {
    const what = pending[root];
    delete pending[root];
    delete refreshTimers[root];
    const s = useRepos.getState();
    if (!what || !s.repos[root]) return;
    if (what.refs) {
      // refs covers .git/config too: the binding lives there (also changed from a terminal)
      void s.refreshBinding(root);
      await s.refreshState(root);
      await Promise.all([s.refreshLog(root), s.refreshStatus(root)]);
    } else {
      await s.refreshStatus(root);
    }
  }, 250);
}
