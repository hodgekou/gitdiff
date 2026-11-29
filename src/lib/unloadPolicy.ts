// Which inactive tabs give back their heavy data (commit list, work status). They keep their repo info and
// state, and reload on activation.

export interface TabActivity {
  root: string;
  /** ms timestamp since which the tab is inactive */
  inactiveSince: number;
  /** holds heavy data now */
  loaded: boolean;
  /** an op runs / is queued or data is loading: never unloaded under its feet */
  busy: boolean;
}

export interface UnloadPolicy {
  /** unload after being inactive this long */
  idleMs: number;
  /** keep at most this many loaded inactive tabs (most recently used first) */
  maxLoaded: number;
}

export const UNLOAD_POLICY: UnloadPolicy = { idleMs: 10 * 60_000, maxLoaded: 5 };

/** Roots to unload now. `tabs` are the inactive tabs only (the active one is never unloaded). */
export function pickUnload(tabs: readonly TabActivity[], now: number, policy: UnloadPolicy = UNLOAD_POLICY): string[] {
  const out: string[] = [];
  const keep: TabActivity[] = [];
  for (const t of tabs) {
    if (!t.loaded || t.busy) continue;
    if (now - t.inactiveSince >= policy.idleMs) out.push(t.root);
    else keep.push(t);
  }
  // LRU: most recently active first; everything past the cap goes.
  keep.sort((a, b) => b.inactiveSince - a.inactiveSince);
  for (const t of keep.slice(Math.max(0, policy.maxLoaded))) out.push(t.root);
  return out;
}
