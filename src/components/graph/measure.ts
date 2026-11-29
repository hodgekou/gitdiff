// Content widths for double-click "auto-fit" of a graph table column (DOM: canvas text metrics).
import type { RefGroup } from "./model";

let ctx: CanvasRenderingContext2D | null = null;

/** Width of `text` rendered in CSS font `font`. */
export function textWidth(text: string, font: string): number {
  ctx ??= document.createElement("canvas").getContext("2d");
  if (!ctx) return text.length * 8;
  ctx.font = font;
  return ctx.measureText(text).width;
}

/** CSS font shorthand of an element (built from longhands: the computed `font` shorthand may be empty). */
export function fontOf(el: Element): string {
  const cs = getComputedStyle(el);
  return `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
}

/** Value of a CSS custom property on :root. */
export const cssVar = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/** Widest of `texts` (deduplicated) in `font`, plus horizontal `padding`. */
export function widestText(texts: Iterable<string>, font: string, padding: number): number {
  let max = 0;
  for (const t of new Set(texts)) if (t) max = Math.max(max, textWidth(t, font));
  return max + padding;
}

// Geometry of a ref pill (graph.css .cg-ref / .cg-pill / .cg-pill-more / .cg-pill-line).
const CELL_PAD_L = 8;
const GAP = 4;
const PILL_PAD = 2 * 8 + 2; // padding + border
const ICON = 14;
const MORE_PAD = 2 * 5;
const LINE_MIN = 12;

/** Width the BRANCH / TAG cell needs to show every row's first pill (and "+N" badge) untruncated. */
export function refCellWidth(groupsBySha: Iterable<RefGroup[]>, pillFont: string, smallFont: string): number {
  let max = 0;
  for (const groups of groupsBySha) {
    const g = groups[0];
    if (!g) continue;
    const icons = [g.isHead, !!g.local, g.remotes.length > 0, !!g.tag].filter(Boolean).length;
    let w = CELL_PAD_L + PILL_PAD + textWidth(g.label, pillFont) + icons * (ICON + GAP);
    if (groups.length > 1) w += GAP + MORE_PAD + textWidth(`+${groups.length - 1}`, smallFont);
    max = Math.max(max, w + GAP + LINE_MIN);
  }
  return max;
}
