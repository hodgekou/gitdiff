// Per-user preferences, persisted to localStorage (guarded: storage may be unavailable).
// Shape, defaults and validation of the stored data live in lib/settingsSchema.ts (unit-tested).
import { create } from "zustand";
import { parseSettings, type Settings } from "../lib/settingsSchema";
import type { CustomEditor } from "../api/editors";
import type { PrFilterConfig } from "../lib/prFilter";
import type { AccountBinding, PrTargetPref } from "../lib/ghAccount";

export type { Theme, DiffMode, DiffLayout, DiffRange, DiffScope, PullMode, Columns, Settings } from "../lib/settingsSchema";

const KEY = "gitdiff.settings.v1";

function load(): Settings {
  try {
    return parseSettings(localStorage.getItem(KEY));
  } catch {
    return parseSettings(null); // storage unavailable
  }
}

interface SettingsStore extends Settings {
  set: (patch: Partial<Settings>) => void;
  addRecent: (root: string) => void;
  setHidden: (root: string, full: string, hidden: boolean) => void;
  trustRepo: (root: string, trusted: boolean) => void;
  /** remember (or forget, with null) the editor used for a repo */
  setRepoEditor: (root: string, id: string | null) => void;
  /** add or replace (same id) a custom editor */
  saveCustomEditor: (e: CustomEditor) => void;
  /** delete a custom editor and every reference to it */
  removeCustomEditor: (id: string) => void;
  setPrFilterGlobal: (cfg: PrFilterConfig) => void;
  /** null: inherit the global PR file filter */
  setPrFilterProject: (root: string, cfg: PrFilterConfig | null) => void;
  /** the branch names branch cleanup skips in a repository (familyKey) */
  setCleanupSkips: (repo: string, names: string[]) => void;
  /** null: pick the base automatically again */
  setCleanupBase: (repo: string, ref: string | null) => void;
  /** gh account of a repository (repoKey); null forgets it */
  setGhAccount: (key: string, binding: AccountBinding | null) => void;
  /** parent / fork pull requests of a repository (familyKey) */
  setPrTarget: (repo: string, pref: PrTargetPref) => void;
}

export const useSettings = create<SettingsStore>((set, get) => ({
  ...load(),
  set: (patch) => set(patch),
  addRecent: (root) => set({ recent: [root, ...get().recent.filter((r) => r !== root)].slice(0, 20) }),
  setHidden: (root, full, hidden) => {
    const cur = new Set(get().hiddenRefs[root] ?? []);
    if (hidden) cur.add(full);
    else cur.delete(full);
    set({ hiddenRefs: { ...get().hiddenRefs, [root]: [...cur] } });
  },
  trustRepo: (root, trusted) => {
    const rest = get().trustedRepos.filter((r) => r !== root);
    set({ trustedRepos: trusted ? [...rest, root] : rest });
  },
  setRepoEditor: (root, id) => {
    const cur = get().repoEditors;
    if ((cur[root] ?? null) === id) return;
    const { [root]: _old, ...rest } = cur;
    set({ repoEditors: id ? { ...rest, [root]: id } : rest });
  },
  saveCustomEditor: (e) => {
    const list = get().customEditors;
    const i = list.findIndex((c) => c.id === e.id);
    set({ customEditors: i < 0 ? [...list, e] : list.map((c, k) => (k === i ? e : c)) });
  },
  removeCustomEditor: (id) => {
    const s = get();
    const repoEditors = Object.fromEntries(Object.entries(s.repoEditors).filter(([, v]) => v !== id));
    set({
      customEditors: s.customEditors.filter((c) => c.id !== id),
      repoEditors,
      defaultEditor: s.defaultEditor === id ? null : s.defaultEditor,
    });
  },
  setPrFilterGlobal: (cfg) => set({ prFilterGlobal: cfg }),
  setCleanupSkips: (repo, names) => set({ cleanupSkips: { ...get().cleanupSkips, [repo]: [...new Set(names)] } }),
  setCleanupBase: (repo, ref) => {
    const { [repo]: _old, ...rest } = get().cleanupBase;
    set({ cleanupBase: ref ? { ...rest, [repo]: ref } : rest });
  },
  setGhAccount: (key, binding) => {
    const { [key]: old, ...rest } = get().ghAccounts;
    if (!binding && !old) return;
    if (binding && old && old.login === binding.login && old.manual === binding.manual) return;
    set({ ghAccounts: binding ? { ...rest, [key]: binding } : rest });
  },
  setPrTarget: (repo, pref) => {
    if (get().prTargets[repo] === pref) return;
    set({ prTargets: { ...get().prTargets, [repo]: pref } });
  },
  setPrFilterProject: (root, cfg) => {
    const cur = get().prFilterProjects;
    if (!cfg) {
      const { [root]: _old, ...rest } = cur;
      set({ prFilterProjects: rest });
    } else {
      set({ prFilterProjects: { ...cur, [root]: cfg } });
    }
  },
}));

function save() {
  try {
    const {
      set: _a, addRecent: _b, setHidden: _c, trustRepo: _d, setRepoEditor: _e, saveCustomEditor: _f, removeCustomEditor: _g, setPrFilterGlobal: _h, setPrFilterProject: _i,
      setCleanupSkips: _j, setCleanupBase: _k, setGhAccount: _l, setPrTarget: _m, ...data
    } = useSettings.getState();
    localStorage.setItem(KEY, JSON.stringify({ ...data, settingsVersion: 2 }));
  } catch {
    /* storage unavailable: settings stay in memory */
  }
}

let saveTimer: number | undefined;
useSettings.subscribe(() => {
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    saveTimer = undefined;
    save();
  }, 300);
});

/** Write a pending (debounced) save right away. */
export function flushSettings() {
  if (saveTimer === undefined) return;
  window.clearTimeout(saveTimer);
  saveTimer = undefined;
  save();
}
// Closing the window / reloading within the debounce window must not lose the last change.
window.addEventListener("beforeunload", flushSettings);
window.addEventListener("pagehide", flushSettings);

export const settings = () => useSettings.getState();
