// Open repositories (tabs) and their live data.
import { create } from "zustand";
import { git, errMsg, type Commit, type RepoInfo, type RepoState, type WorkStatus } from "../api/git";
import { accounts, type RepoBinding } from "../api/accounts";
import { flushSettings, settings, useSettings } from "./settings";
import { confirmDialog, toast } from "../components/ui";
import { m } from "../i18n/locales/ops";
import { hashJson } from "../lib/hash";
import { createLimiter } from "../lib/limit";
import { refSignature, statusKey } from "../lib/refSignature";
import { pickUnload } from "../lib/unloadPolicy";
import { familyKey, insertNearFamily } from "../lib/worktree";
import { clearFresh, clearUnread, forgetUnread, markUnread } from "./unread";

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
  | { kind: "pr"; number: number }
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
  /** the first load (or the reload after an unload) is running */
  loading: boolean;
  /**
   * `commits` / `status` are filled. Background tabs restored at startup aren't loaded until first
   * activated, and inactive tabs drop that data after a while (see sweepInactiveTabs).
   */
  loaded: boolean;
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
  /**
   * State, then the log if the refs it is drawn from changed (always with `forceLog`), plus the status.
   * Inactive repos queue behind the background limit; unloaded ones are only marked stale.
   */
  refreshAll: (root: string, forceLog?: boolean) => Promise<void>;
  /** State, then the log / status only if what they depend on changed (refs / HEAD). */
  refreshRefs: (root: string) => Promise<void>;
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
      const trust = await ensureTrusted(root, info.mainRoot ?? null);
      if (trust !== "ok") return { error: trust };
    }
    if (!get().repos[root]) {
      const data: RepoData = {
        info,
        state: null,
        commits: [],
        status: null,
        logLimit: settings().logLimit,
        loading: false,
        loaded: false,
        // reopened in this session: back to the commit it was left on (see closedScenes)
        selection: takeClosedScene(root) ?? { kind: "wip" },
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
      // Not active: loads on first activation (watcher events meanwhile only mark it stale).
      if (!activate) stale.set(root, allStale());
      git.watchRepo(root, info.gitDir).catch(() => {});
    }
    // Startup restore keeps the saved order; a tab opened later goes next to its repository's other
    // worktrees (see insertNearFamily), so one repository's tabs stay together.
    const tabs = get().tabs.includes(root)
      ? get().tabs
      : opts.boot
        ? insertOrdered(get().tabs, root, bootOrder)
        : insertNearFamily(get().tabs, root, get().active, familyOf);
    const missing = get().missing.filter((m) => m !== root && m !== path);
    set({ tabs, missing, ...(activate ? switchPatch(get(), root) : {}) });
    settings().addRecent(root);
    persistTabs();
    if (activate) {
      sweepInactiveTabs();
      await ensureFresh(root);
    }
    return { root };
  },

  forgetMissing: (path) => {
    set({ missing: get().missing.filter((m) => m !== path) });
    persistTabs();
  },

  closeTab: (root) => {
    rememberClosedScene(root, get().repos[root]);
    forgetUnread(root);
    forgetRefresh(root);
    const tabs = get().tabs.filter((t) => t !== root);
    const repos = { ...get().repos };
    delete repos[root];
    git.unwatchRepo(root).catch(() => {});
    if (get().active !== root) {
      set({ tabs, repos });
      persistTabs();
      return;
    }
    const idx = get().tabs.indexOf(root);
    const next = tabs[Math.min(idx, tabs.length - 1)] ?? null;
    // (the closed tab is gone from `repos`, so switchPatch has nothing to reset for it)
    set({ tabs, ...switchPatch({ active: null, repos }, next) });
    persistTabs();
    if (next) void ensureFresh(next);
  },

  setActive: (root) => {
    if (root === get().active) {
      if (root) void ensureFresh(root);
      return;
    }
    set(switchPatch(get(), root));
    persistTabs();
    sweepInactiveTabs();
    if (root) void ensureFresh(root);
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
      if (!cur || sameValue(root, "state", cur.state, state)) return;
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
        const hiddenList = useSettings.getState().hiddenRefs[root] ?? [];
        const hidden = new Set(hiddenList);
        let tips: string[] = [];
        if (hidden.size > 0 && r.state) {
          tips = r.state.refs.filter((x) => !hidden.has(x.full)).map((x) => x.full);
          if (r.state.head.sha) tips.push("HEAD");
        }
        // what this log is drawn from (refs read at most as new as the log itself)
        const sig = refSignature(r.state, hiddenList);
        return git.log(root, tips, r.logLimit).then((commits) => ({ commits, sig }));
      },
      (res) => {
        const cur = get().repos[root];
        if (!cur || !res || !holdsData(cur)) return; // unloaded meanwhile: drop it
        logSigs.set(root, res.sig);
        // Same commits in the same order: keep the old array so the graph layout isn't rebuilt.
        if (sameCommits(cur.commits, res.commits)) return;
        get().patch(root, { commits: res.commits });
      },
    ),

  refreshStatus: (root) =>
    singleFlight(
      root,
      "status",
      () => {
        const key = statusKey(get().repos[root]?.state ?? null);
        return git.status(root).then((status) => ({ status, key }));
      },
      (res) => {
        const cur = get().repos[root];
        if (!cur || !holdsData(cur)) return; // unloaded meanwhile: drop it
        statusKeys.set(root, res.key);
        if (!sameValue(root, "status", cur.status, res.status)) get().patch(root, { status: res.status });
        bumpStatusTick(root);
      },
    ),

  refreshAll: async (root, forceLog = false) => {
    const r = get().repos[root];
    if (!r) return;
    if (!holdsData(r)) {
      markStale(root, { state: true, log: true, status: true });
      return;
    }
    const work = () => refreshRefsThen(root, true, forceLog);
    await (get().active === root ? work() : backgroundLimit.run(work));
  },

  refreshRefs: async (root) => {
    const r = get().repos[root];
    if (!r) return;
    if (!holdsData(r)) {
      markStale(root, { state: true });
      return;
    }
    const work = () => refreshRefsThen(root, false, false);
    await (get().active === root ? work() : backgroundLimit.run(work));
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
    // per visit: back to the default when the tab is deactivated (see switchPatch)
    get().patch(root, { logLimit: r.logLimit + settings().logLimit });
    await get().refreshLog(root);
  },

  select: (root, sel, scroll = false) => {
    const r = get().repos[root];
    if (!r) return;
    // looking at the working tree is what the "new changes" entry asks for
    if (sel?.kind === "wip") clearFresh(root);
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

/** Which repository an open tab belongs to (tabs of one repository's worktrees share it). */
const familyOf = (root: string) => {
  const info = useRepos.getState().repos[root]?.info;
  return info ? familyKey(info) : root;
};

/**
 * What a tab was showing when it was closed, for this app session only: closing a tab to make room
 * must not cost the place you were at. Only the selection is kept here; the graph remembers its own
 * scroll position per repo, and the terminal's shell ends with the tab.
 */
const closedScenes = new Map<string, Selection>();
const MAX_CLOSED_SCENES = 200;
function rememberClosedScene(root: string, r: RepoData | undefined) {
  if (!r?.selection || r.selection.kind === "wip") {
    closedScenes.delete(root);
    return;
  }
  closedScenes.delete(root);
  closedScenes.set(root, r.selection);
  if (closedScenes.size > MAX_CLOSED_SCENES) closedScenes.delete(closedScenes.keys().next().value as string);
}
function takeClosedScene(root: string): Selection | undefined {
  const sel = closedScenes.get(root);
  closedScenes.delete(root);
  return sel;
}

/** In-flight trust checks per root (a repo opened twice at once asks once). */
const trustChecks = new Map<string, Promise<"ok" | "declined" | "check">>();

/**
 * The repo's own config / hooks can make git run arbitrary programs (core.fsmonitor, hooks, filters…).
 * Ask before running anything else in a repo that does, unless the user already trusted it.
 */
function ensureTrusted(root: string, mainRoot: string | null = null): Promise<"ok" | "declined" | "check"> {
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
    // A linked worktree shares its repository's config and hooks. When the main worktree is trusted and
    // would run exactly the same programs, the user has already agreed to them: don't ask once per
    // worktree. Anything that differs (e.g. a per-worktree config) still asks.
    if (mainRoot && mainRoot !== root && settings().trustedRepos.includes(mainRoot)) {
      try {
        const mainReasons = await git.trustCheck(mainRoot);
        if (Array.isArray(mainReasons) && mainReasons.length === reasons.length && reasons.every((r) => mainReasons.includes(r))) return "ok";
      } catch {
        /* cannot compare: ask */
      }
    }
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
  window.clearTimeout(countTimers[root]);
  delete countTimers[root];
  flights.delete(root);
  delete bindingSeq[root];
  valueHashes.delete(root);
  logSigs.delete(root);
  statusKeys.delete(root);
  stale.delete(root);
  inactiveSince.delete(root);
  quiet.delete(root);
  loads.delete(root);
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

/**
 * Fingerprint (hash of the JSON, not the JSON itself) of the last applied value per repo/kind, so the
 * current value is neither re-serialised on every refresh nor kept around a second time as a string.
 */
const valueHashes = new Map<string, Partial<Record<RefreshKind, { ref: unknown; hash: string }>>>();
function sameValue(root: string, kind: RefreshKind, cur: unknown, next: unknown): boolean {
  let byKind = valueHashes.get(root);
  if (!byKind) valueHashes.set(root, (byKind = {}));
  const cached = byKind[kind];
  const curHash = cached && cached.ref === cur ? cached.hash : hashJson(cur);
  const nextHash = hashJson(next);
  const same = curHash === nextHash;
  byKind[kind] = same ? { ref: cur, hash: curHash } : { ref: next, hash: nextHash };
  return same;
}

// ---------------------------------------------------------------- what needs re-reading
/** Fingerprint of the refs / HEAD / stashes / hidden refs the current log was read from (see refSignature). */
const logSigs = new Map<string, string>();
/** HEAD commit + operation the current status was read with (see statusKey). */
const statusKeys = new Map<string, string>();

const logOutdated = (root: string) =>
  logSigs.get(root) !== refSignature(useRepos.getState().repos[root]?.state ?? null, useSettings.getState().hiddenRefs[root] ?? []);
const statusOutdated = (root: string) => statusKeys.get(root) !== statusKey(useRepos.getState().repos[root]?.state ?? null);

/**
 * Re-read the state, then the log only if its inputs changed (or `forceLog`), and the status if asked
 * (`status`) or if HEAD's commit / the in-progress operation moved (staged = index vs HEAD).
 */
async function refreshRefsThen(root: string, status: boolean, forceLog: boolean) {
  const s = useRepos.getState();
  await s.refreshState(root);
  if (!useRepos.getState().repos[root]) return; // closed meanwhile
  const tasks: Promise<void>[] = [];
  if (forceLog || logOutdated(root)) tasks.push(s.refreshLog(root));
  if (status || statusOutdated(root)) tasks.push(s.refreshStatus(root));
  await Promise.all(tasks);
}

/** Has (or is loading) commits / status; unloaded tabs drop late responses. */
const holdsData = (r: RepoData) => r.loaded || r.loading;

/** At most this many repos refresh in the background at once (startup restore, inactive tabs). */
export const backgroundLimit = createLimiter(3);

// ---------------------------------------------------------------- lazy / inactive tabs
/** What an inactive tab must re-read when it is activated next (set by watcher events meanwhile). */
interface Stale {
  state: boolean;
  /** forced (e.g. its log was cut back to the default length); otherwise decided by the ref signature */
  log: boolean;
  status: boolean;
  binding: boolean;
}
const stale = new Map<string, Stale>();
const allStale = (): Stale => ({ state: true, log: true, status: true, binding: true });
function markStale(root: string, p: Partial<Stale>) {
  const cur = stale.get(root) ?? { state: false, log: false, status: false, binding: false };
  stale.set(root, {
    state: cur.state || !!p.state,
    log: cur.log || !!p.log,
    status: cur.status || !!p.status,
    binding: cur.binding || !!p.binding,
  });
}

/** When each inactive tab was last active (LRU for unloading). */
const inactiveSince = new Map<string, number>();
/** Running (re)loads per repo, so a quick A → B → A doesn't load A twice. */
const loads = new Map<string, Promise<void>>();

/**
 * Store patch that makes `next` the active tab. The tab being left gets its per-visit "load more" reset
 * (commits cut back to the default page; the log is re-read on its next activation); an unloaded `next`
 * shows its loading state right away.
 */
function switchPatch(s: { active: string | null; repos: Record<string, RepoData> }, next: string | null): Pick<RepoStore, "active" | "repos"> {
  let repos = s.repos;
  if (s.active === next) return { active: next, repos };
  const now = Date.now();
  const prev = s.active;
  const p = prev ? repos[prev] : undefined;
  if (prev && p) {
    inactiveSince.set(prev, now);
    const limit = settings().logLimit;
    if (p.logLimit !== limit) {
      repos = { ...repos, [prev]: { ...p, logLimit: limit, commits: p.commits.length > limit ? p.commits.slice(0, limit) : p.commits } };
      markStale(prev, { log: true });
    }
  }
  if (next) {
    inactiveSince.delete(next);
    clearUnread(next);
    // already on the working tree: there is nothing left to point at
    if (repos[next]?.selection?.kind === "wip") clearFresh(next);
    const n = repos[next];
    if (n && !n.loaded && !n.loading) repos = { ...repos, [next]: { ...n, loading: true } };
  }
  return { active: next, repos };
}

/** Bring a (just activated) tab up to date: a full load if unloaded, else only what went stale while inactive. */
function ensureFresh(root: string): Promise<void> {
  const running = loads.get(root);
  if (running) return running;
  const p = (async () => {
    const s = useRepos.getState();
    const r = s.repos[root];
    if (!r) return;
    if (!r.loaded) {
      stale.delete(root);
      if (!r.loading) s.patch(root, { loading: true });
      await s.refreshAll(root, true);
      s.patch(root, { loading: false, loaded: true });
      void s.refreshBinding(root);
      return;
    }
    const st = stale.get(root);
    if (!st) return;
    stale.delete(root);
    if (st.binding) void s.refreshBinding(root);
    if (st.state) await refreshRefsThen(root, st.status, st.log);
    else await Promise.all([st.log ? s.refreshLog(root) : null, st.status ? s.refreshStatus(root) : null]);
  })();
  loads.set(root, p);
  void p.finally(() => {
    if (loads.get(root) === p) loads.delete(root);
  });
  return p;
}

/** Drop the heavy data of a tab (kept: info, state, selection, undo history, terminal); reloads on activation. */
function unload(root: string) {
  const s = useRepos.getState();
  const r = s.repos[root];
  if (!r || !r.loaded || s.active === root) return;
  s.patch(root, { commits: [], status: null, loaded: false, loading: false, logLimit: settings().logLimit });
  logSigs.delete(root);
  statusKeys.delete(root);
  const hashes = valueHashes.get(root);
  if (hashes) delete hashes.status;
  stale.set(root, allStale());
}

/** Unload inactive tabs idle for too long / beyond the LRU cap (see pickUnload). */
export function sweepInactiveTabs(now = Date.now()) {
  const { active, repos } = useRepos.getState();
  const tabs = Object.keys(repos)
    .filter((root) => root !== active)
    .map((root) => {
      const r = repos[root];
      return { root, inactiveSince: inactiveSince.get(root) ?? now, loaded: r.loaded, busy: !!r.busy || r.loading || loads.has(root) };
    });
  for (const root of pickUnload(tabs, now)) unload(root);
}

/** Periodic unload sweep (one interval for all tabs); returns its disposer. */
export function startTabSweep(everyMs = 60_000): () => void {
  const id = window.setInterval(() => sweepInactiveTabs(), everyMs);
  return () => window.clearInterval(id);
}

// ---------------------------------------------------------------- app-initiated refresh vs. the watcher
/**
 * After the app itself changed a repo and re-read it, the fs watcher reports the same change again
 * (~350 ms debounce in the backend + 250 ms here). Coalesce events inside the quiet interval into a
 * trailing refresh. The watcher cannot distinguish our own writes from external changes.
 */
const QUIET_MS = 1000;
const quiet = new Map<string, { running: number; until: number; refs: boolean; worktree: boolean }>();

export async function refreshAfterWrite(root: string, covers: { refs: boolean; worktree: boolean }, refresh: () => Promise<void>) {
  const q = quiet.get(root);
  const cur = q && (q.running > 0 || Date.now() < q.until) ? q : { running: 0, until: 0, refs: false, worktree: false };
  cur.running++;
  cur.refs ||= covers.refs;
  cur.worktree ||= covers.worktree;
  quiet.set(root, cur);
  try {
    await refresh();
  } finally {
    cur.running--;
    cur.until = Date.now() + QUIET_MS;
  }
}

function quietDelay(root: string, refs: boolean, worktree: boolean): number {
  const q = quiet.get(root);
  if (!q) return 0;
  const remaining = q.until - Date.now();
  if (q.running === 0 && remaining <= 0) quiet.delete(root);
  return (refs && q.refs) || (worktree && q.worktree) ? remaining : 0;
}

// ---------------------------------------------------------------- live refresh
const refreshTimers: Record<string, number> = {};
const pending: Record<string, { refs: boolean; worktree: boolean; files: boolean }> = {};

/**
 * Files of a tab that is not on screen changed: flag it (tab dot + "new changes" entry). Not for
 * changes the app made itself there (an op still running or just finished in that tab).
 */
function noteBackgroundChange(root: string, files: boolean) {
  if (!files) return;
  const r = useRepos.getState().repos[root];
  if (!r || r.busy || quietDelay(root, false, true) > 0) return;
  markUnread(root);
}
/** Long enough that a burst of writes (an agent editing, a build) costs one `git status`. */
const BACKGROUND_COUNT_DELAY = 1500;
const countTimers: Record<string, number> = {};
/**
 * Keep the uncommitted-files count of a loaded, inactive tab current: the dot next to it says
 * "something changed", so a count from before that change would contradict it. Status only (one
 * read-only git process, behind the background limit); everything else still waits for activation.
 */
function scheduleBackgroundCount(root: string) {
  window.clearTimeout(countTimers[root]);
  countTimers[root] = window.setTimeout(() => {
    delete countTimers[root];
    const s = useRepos.getState();
    const r = s.repos[root];
    if (!r || s.active === root || !holdsData(r)) return;
    void backgroundLimit.run(() => useRepos.getState().refreshStatus(root));
  }, BACKGROUND_COUNT_DELAY);
}

/**
 * Coalesce refresh requests coming from the fs watcher (debounce; the refreshes themselves are single-flight).
 * Only the active tab re-reads anything: an inactive one is just marked stale (no git process) and catches
 * up when activated. A refs-only event (e.g. FETCH_HEAD) re-reads the status only if HEAD moved, and the
 * log only if a ref / HEAD / stash changed.
 */
export function scheduleRefresh(root: string, refs: boolean, worktree: boolean, files = worktree) {
  const s0 = useRepos.getState();
  if (!s0.repos[root]) return;
  if (!refs && !worktree) return;
  if (s0.active !== root) {
    noteBackgroundChange(root, files);
    markStale(root, { state: refs, binding: refs, status: worktree });
    if (files) scheduleBackgroundCount(root);
    return;
  }
  const p = pending[root] ?? { refs: false, worktree: false, files: false };
  const next = { refs: p.refs || refs, worktree: p.worktree || worktree, files: p.files || files };
  pending[root] = next;
  window.clearTimeout(refreshTimers[root]);
  refreshTimers[root] = window.setTimeout(async () => {
    const what = pending[root];
    delete pending[root];
    delete refreshTimers[root];
    const s = useRepos.getState();
    if (!what || !s.repos[root]) return;
    if (s.active !== root) {
      // switched away during the debounce
      noteBackgroundChange(root, what.files);
      markStale(root, { state: what.refs, binding: what.refs, status: what.worktree });
      return;
    }
    if (what.refs) {
      // refs covers .git/config too: the binding lives there (also changed from a terminal)
      void s.refreshBinding(root);
      await refreshRefsThen(root, what.worktree, false);
    } else {
      await s.refreshStatus(root);
    }
  }, Math.max(250, quietDelay(root, next.refs, next.worktree)));
}
