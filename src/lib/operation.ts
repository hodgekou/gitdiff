// Labels and allowed actions of an in-progress git operation (merge / rebase / … state of the repo).
import type { Operation } from "../api/git";

const LABELS: Record<Operation, string> = {
  merge: "合并",
  rebase: "Rebase",
  "cherry-pick": "Cherry-pick",
  revert: "Revert",
  am: "git am（应用补丁）",
  bisect: "bisect",
};

export function opLabel(op: Operation): string {
  return LABELS[op] ?? op;
}
/** bisect has nothing to continue: it can only be ended (`git bisect reset`). */
export function opCanContinue(op: Operation): boolean {
  return op !== "bisect";
}
export function opCanSkip(op: Operation): boolean {
  return op === "rebase" || op === "am";
}
/** Label of the abort button. */
export function opAbortLabel(op: Operation): string {
  return op === "bisect" ? "结束 bisect" : "中止";
}
