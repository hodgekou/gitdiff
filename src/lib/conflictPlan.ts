// Pure conflict-resolution planning shared by WipPanel and DiffView.

export type ConflictSide = "ours" | "theirs";

export interface ConflictEntry {
  path: string;
  xy: string;
}

export interface ConflictResolutionItem {
  path: string;
  xy: string;
  side: ConflictSide;
  deletes: boolean;
}

export interface ConflictResolutionPlan {
  side: ConflictSide;
  items: ConflictResolutionItem[];
  deletePaths: string[];
  overwritePaths: string[];
}

/** Whether choosing `side` on an unmerged `xy` (X = ours, Y = theirs) runs `git rm` because the chosen
 *  stage is missing. Mirrors `Action::ResolveWith` in commands.rs. */
export function willDeleteFile(xy: string, side: ConflictSide): boolean {
  switch (xy) {
    case "DU":
    case "UA":
      return side === "ours";
    case "UD":
    case "AU":
      return side === "theirs";
    case "DD":
      return true;
    default:
      return false;
  }
}

export function planConflictResolution(
  entries: ReadonlyArray<ConflictEntry>,
  side: ConflictSide,
): ConflictResolutionPlan {
  const items: ConflictResolutionItem[] = [];
  const deletePaths: string[] = [];
  const overwritePaths: string[] = [];
  for (const e of entries) {
    const deletes = willDeleteFile(e.xy, side);
    items.push({ path: e.path, xy: e.xy, side, deletes });
    if (deletes) deletePaths.push(e.path);
    else overwritePaths.push(e.path);
  }
  return { side, items, deletePaths, overwritePaths };
}

/** Confirm when resolution deletes any file or overwrites several at once (no silent data loss). */
export function shouldConfirmResolution(plan: ConflictResolutionPlan): boolean {
  return plan.deletePaths.length > 0 || plan.items.length > 1;
}
