// What the commit graph's log is drawn from. The log only changes when one of these does (commits are
// immutable), so an unchanged signature lets a refresh skip re-reading thousands of commits.
import type { RepoState } from "../api/git";
import { hashString } from "./hash.ts";

/**
 * Signature of the inputs of `git log`: HEAD (sha + branch), every ref (full name + sha, order-independent),
 * the stashes and the refs hidden from the graph. null state = no state read yet.
 */
export function refSignature(state: RepoState | null, hidden: readonly string[] = []): string {
  if (!state) return "none";
  const refs = state.refs.map((r) => `${r.full}=${r.sha}`).sort();
  const parts = [
    `head:${state.head.branch ?? ""}@${state.head.sha ?? ""}`,
    ...refs,
    `stash:${state.stashes.map((s) => s.sha).join(",")}`,
    `hidden:${[...hidden].sort().join(",")}`,
  ];
  // NUL can't occur in ref names or shas: an unambiguous separator.
  return hashString(parts.join("\u0000"));
}

/**
 * What the work status depends on besides the index / working tree (which the fs watcher reports on
 * its own): the commit HEAD points at (staged = index vs HEAD) and the in-progress operation.
 */
export function statusKey(state: RepoState | null): string {
  return state ? `${state.head.sha ?? ""}|${state.operation ?? ""}` : "none";
}
