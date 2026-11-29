// Row window of a virtualized list that changes in steps: scrolling inside a step renders nothing new,
// so a scroll handler can store just the step index (`scrollStep`) and React only re-renders when the
// index changes (once every `step` rows instead of on every scroll event).

/** Index of the step `scrollTop` falls in. */
export function scrollStep(scrollTop: number, rowH: number, step: number): number {
  if (!(rowH > 0) || !(step > 0)) return 0;
  return Math.max(0, Math.floor(Math.max(0, scrollTop) / (rowH * step)));
}

/**
 * Rows [start, end) to render for scroll step `stepIndex` in a viewport `viewH` px tall: every row that
 * can be visible anywhere within the step, plus `overscan` rows on each side, clamped to [0, count).
 */
export function stepWindow(
  stepIndex: number,
  viewH: number,
  rowH: number,
  count: number,
  step: number,
  overscan: number,
): { start: number; end: number } {
  if (!(rowH > 0) || count <= 0) return { start: 0, end: 0 };
  const first = stepIndex * step; // first row visible at the top of the step
  // the bottom edge is at most (step) rows further down when scrolled to the end of the step
  const lastVisible = first + step + Math.ceil(Math.max(0, viewH) / rowH);
  const start = Math.max(0, Math.min(count, first - overscan));
  const end = Math.max(start, Math.min(count, lastVisible + overscan));
  return { start, end };
}
