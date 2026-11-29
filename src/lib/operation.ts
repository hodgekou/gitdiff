// Labels and allowed actions of an in-progress git operation (merge / rebase / … state of the repo).
import type { Operation } from "../api/git";
import { m } from "../i18n/locales/lib.ts";

const LABELS: Record<Operation, Parameters<typeof m.t>[0]> = {
  merge: "opMerge",
  rebase: "opRebase",
  "cherry-pick": "opCherryPick",
  revert: "opRevert",
  am: "opAm",
  bisect: "opBisect",
};

/** Localized name of the operation (current locale, read at call time). */
export function opLabel(op: Operation): string {
  const key = LABELS[op];
  return key ? m.t(key) : op;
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
  return m.t(op === "bisect" ? "opEndBisect" : "opAbort");
}
