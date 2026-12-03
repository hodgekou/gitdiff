// What the commit graph's log is drawn from. The log only changes when one of these does (commits are
// immutable), so an unchanged signature lets a refresh skip re-reading thousands of commits.
import type { RepoState } from "../api/git";
import { hashString } from "./hash.ts";

/** Signature of the inputs of `git log`: HEAD, every ref (order-independent), stashes and hidden refs. */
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

/** What the work status depends on besides index / working tree (reported by the fs watcher): HEAD's
 *  commit (staged = index vs HEAD) and the in-progress operation. */
export function statusKey(state: RepoState | null): string {
  return state ? `${state.head.sha ?? ""}|${state.operation ?? ""}` : "none";
}
