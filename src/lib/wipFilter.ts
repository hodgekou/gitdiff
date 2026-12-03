// WIP panel: file-type filter over the working-tree changes (same roles / rules as the PR file filter),
// the files "stage filtered files" stages, and the Unstaged / Staged split ratio (unit-tested).
import type { PathEntry } from "./paths.ts";
import {
  analyzePrFiles,
  matchesPrFilter,
  type ChipState,
  type FileRole,
  type PrFileSummary,
  type PrFilterRules,
  type PrFilterState,
} from "./prFilter.ts";

/** What the "stage filtered files" button covers while no role chip is set. */
export const DEFAULT_STAGE_ROLES: readonly FileRole[] = ["test", "mock"];

/** A role-only filter (the WIP panel has no extension / glob filter). */
export const roleFilter = (role: Partial<Record<FileRole, ChipState>>): PrFilterState => ({ role, ext: {}, glob: "" });

/** Role counts over the distinct paths of both lists (a file can be partly staged). */
export function summarizeWip(lists: readonly (readonly PathEntry[])[], rules: PrFilterRules): PrFileSummary {
  const paths = new Set<string>();
  for (const l of lists) for (const f of l) paths.add(f.path);
  return analyzePrFiles([...paths], rules);
}

export function filterWip<T extends PathEntry>(files: readonly T[], role: Partial<Record<FileRole, ChipState>>, rules: PrFilterRules): T[] {
  if (Object.keys(role).length === 0) return [...files];
  const f = roleFilter(role);
  return files.filter((x) => matchesPrFilter(x.path, f, rules));
}

/** Unstaged files the "stage filtered files" button stages: the filtered ones when a role chip is set, else tests and mocks. */
export function stageTargets<T extends PathEntry>(unstaged: readonly T[], role: Partial<Record<FileRole, ChipState>>, rules: PrFilterRules): T[] {
  const sel = Object.keys(role).length > 0 ? role : Object.fromEntries(DEFAULT_STAGE_ROLES.map((r) => [r, 1 as const]));
  return filterWip(unstaged, sel, rules);
}

/** Lowest / highest share of the Unstaged section (each section keeps at least this much). */
export const WIP_SPLIT_MIN = 0.1;
export const WIP_SPLIT_MAX = 0.9;
/** Minimum height of either section while dragging, in px. */
export const WIP_SECTION_MIN_PX = 90;

/** Share of the Unstaged section after dragging the divider by `delta` px from `startPx` (out of `totalPx`). */
export function dragSplit(startPx: number, delta: number, totalPx: number): number {
  if (totalPx <= 0) return 0.5;
  const min = Math.min(WIP_SECTION_MIN_PX, totalPx / 2);
  const px = Math.max(min, Math.min(totalPx - min, startPx + delta));
  return Math.max(WIP_SPLIT_MIN, Math.min(WIP_SPLIT_MAX, px / totalPx));
}

/** Smallest height of the commit Description field, and of the file area above the commit box, in px. */
export const COMMIT_DESC_MIN_PX = 40;
export const WIP_FILES_MIN_PX = 120;

/** Description height after dragging the divider above the commit box by `delta` px (up = taller); it may only
 *  grow into the file area (`bodyPx` tall) beyond WIP_FILES_MIN_PX. */
export function dragCommitDesc(startPx: number, delta: number, bodyPx: number): number {
  const max = Math.max(startPx, startPx + bodyPx - WIP_FILES_MIN_PX);
  return Math.round(Math.max(COMMIT_DESC_MIN_PX, Math.min(max, startPx - delta)));
}
