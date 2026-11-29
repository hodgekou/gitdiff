// Classify `git push` failures. git prints the per-ref status markers ("[rejected]", "[remote rejected]")
// and their reasons ("non-fast-forward", "fetch first", "stale info") untranslated, so matching them is
// locale-independent.

/** The server (a hook, branch protection, …) refused the push: forcing would not help. */
function serverRefused(msg: string): boolean {
  return /\[remote rejected\]|pre-receive hook|update hook|hook declined|protected branch|GH006|GL-HOOK-ERR/i.test(msg);
}

/**
 * A plain push was rejected only because the remote branch has commits we don't have
 * (" ! [rejected]  main -> main (non-fast-forward)" / "(fetch first)") – the one case where offering a
 * force push makes sense.
 */
export function isNonFastForward(msg: string): boolean {
  if (serverRefused(msg)) return false;
  return /\[rejected\]/.test(msg) && /\((non-fast-forward|fetch first)\)|non-fast-forward|fetch first/i.test(msg);
}

/** A --force-with-lease push was refused because the remote branch is no longer what we expected. */
export function isLeaseFailure(msg: string): boolean {
  if (serverRefused(msg)) return false;
  return /\[rejected\]/.test(msg) && /stale info/i.test(msg);
}
