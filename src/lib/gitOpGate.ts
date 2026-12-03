// Admission gate between Git ops and update install (pure, unit-tested). Once the final idle check passes,
// `tryLockForUpdate` synchronously closes admission before `await install()` starts, for repo op queues
// (`run`), global Git ops (`trackGlobalGitOp`) and `backgroundFetch`. Any non-installed outcome unlocks it.

export interface GitOpGate {
  isLockedForUpdate: () => boolean;
  /** Lock admission if `activeLabels()` is empty (returns null); else return the labels, leaving it open. */
  tryLockForUpdate: (activeLabels: () => string[]) => string[] | null;
  unlockForUpdate: () => void;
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
