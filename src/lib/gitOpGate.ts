// Synchronous frontend business-operation admission gate between Git ops and update install.
// Pure module (no React / Tauri imports, unit-tested).
//
// Once the user confirms installation and the final `activeGitOps()` check reports idle,
// `tryLockForUpdate` synchronously closes admission before `await install()` starts:
// - repo op queues (`run`)
// - global Git ops (`trackGlobalGitOp`: clone, worktree, PR fetch, apply-default-to-all)
// - periodic `backgroundFetch`
// - automatic `applyDefaultAccount`
// Any non-installed outcome or error unlocks admission via `unlockForUpdate`.

export interface GitOpGate {
  isLockedForUpdate: () => boolean;
  /**
   * Synchronously check `activeLabels()` and, when empty, lock admission for new Git ops.
   * Returns the active labels if busy (leaving admission open), or `null` once locked.
   */
  tryLockForUpdate: (activeLabels: () => string[]) => string[] | null;
  /** Reopen Git business operation admission after a failed / non-installed attempt. */
  unlockForUpdate: () => void;
  /** True when a new Git business operation is allowed to start. */
  canStartGitOp: () => boolean;
}

export function createGitOpGate(): GitOpGate {
  let locked = false;
  return {
    isLockedForUpdate: () => locked,
    tryLockForUpdate: (activeLabels) => {
      const active = activeLabels();
      if (active.length > 0) return active;
      locked = true;
      return null;
    },
    unlockForUpdate: () => {
      locked = false;
    },
    canStartGitOp: () => !locked,
  };
}
