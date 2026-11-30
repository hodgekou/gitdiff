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

/**
 * Whether choosing `side` on an unmerged porcelain `xy` (X = ours, Y = theirs) removes the file
 * (`git rm`) instead of checking out a blob. Mirrors `commands.rs` `Action::ResolveWith` (chosen
 * stage missing -> `git rm`).
 */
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

/** Build a deterministic resolution plan for one or more conflicted files. */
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

/**
 * Confirm whenever resolution will delete at least one file (`git rm`) or overwrite multiple files
 * at once (avoiding silent data loss on batch or delete/modify conflicts).
 */
export function shouldConfirmResolution(plan: ConflictResolutionPlan): boolean {
  return plan.deletePaths.length > 0 || plan.items.length > 1;
}
