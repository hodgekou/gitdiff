// Vertical virtualization with a sticky viewport.
// The outer element scrolls vertically over a spacer as tall as all rows; a sticky, viewport-sized child
// renders only the visible rows. Children may contain horizontally scrolling panes (overflow-x: auto,
// overflow-y: hidden): vertical wheel events chain to the outer scroller, so vertical scroll is shared
// while every pane keeps its own horizontal scroll and its scrollbar stays at the bottom of the view.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";

export interface VRange {
  /** first rendered row */
  first: number;
  /** one past the last rendered row */
  last: number;
  /** px to shift the rendered rows by (<= 0) */
  offsetY: number;
  viewH: number;
}

export interface VirtualHandle {
  /** scroll so that row-space `y` is at the top of the view */
  scrollToY: (y: number) => void;
  /** row-space y at the top of the view */
  scrollTop: () => number;
  viewH: () => number;
  /** embedded: where row-space 0 is in the shared scroller's content (0 when not embedded) */
  base: () => number;
}

/**
 * Embedded mode (the "All files" diff): many scrollers' rows share one outer scrolling element. Each
 * keeps a sticky viewport inside its own block, below the sticky file header, and renders the rows that
 * the outer element's visible part covers.
 */
export interface EmbedScroll {
  el: HTMLElement;
  /** px at the top of `el` covered by sticky headers */
  stickyTop: number;
}

const OVERSCAN = 8;
/** room for a horizontal scrollbar under the last row */
const BOTTOM_PAD = 14;

/** Largest i with offsets[i] <= y. */
export function rowAt(offsets: ArrayLike<number>, count: number, y: number): number {
  let lo = 0;
  let hi = count - 1;
  if (hi < 0) return 0;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (offsets[mid] <= y) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Prefix sums of row heights (length = count + 1). */
export function prefixOffsets(count: number, height: (i: number) => number): Float64Array {
  const o = new Float64Array(count + 1);
  for (let i = 0; i < count; i++) o[i + 1] = o[i] + height(i);
  return o;
}

export function VirtualScroller({
  offsets,
  count,
  handle,
  className,
  changes,
  embed,
  children,
}: {
  offsets: ArrayLike<number>;
  count: number;
  handle?: RefObject<VirtualHandle | null>;
  className?: string;
  changes?: { offsets: readonly number[]; label: (index: number) => string };
  embed?: EmbedScroll;
  children: (r: VRange) => ReactNode;
}) {
  if (embed) return <EmbeddedScroller offsets={offsets} count={count} handle={handle} className={className} embed={embed}>{children}</EmbeddedScroller>;
  return <OwnScroller offsets={offsets} count={count} handle={handle} className={className} changes={changes}>{children}</OwnScroller>;
}

function OwnScroller({
  offsets,
  count,
  handle,
  className,
  changes,
  children,
}: {
  offsets: ArrayLike<number>;
  count: number;
  handle?: RefObject<VirtualHandle | null>;
  className?: string;
  changes?: { offsets: readonly number[]; label: (index: number) => string };
  children: (r: VRange) => ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(0);
  const [viewH, setViewH] = useState(600);
  const raf = useRef(0);
  const total = offsets[count] ?? 0;
  const contentH = Math.max(total + BOTTOM_PAD, viewH);

  // Native webview zoom keeps scrollTop / clientHeight in CSS px: no conversion needed.
  const measure = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    setTop(el.scrollTop);
    setViewH(el.clientHeight);
  }, []);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    measure();
    const ro = new ResizeObserver(() => measure());
    ro.observe(el);
    return () => ro.disconnect();
  }, [measure]);

  // content height changed: the browser may have clamped scrollTop
  useLayoutEffect(() => measure(), [measure, contentH]);

  useEffect(() => () => cancelAnimationFrame(raf.current), []);

  const onScroll = () => {
    cancelAnimationFrame(raf.current);
    raf.current = requestAnimationFrame(measure);
  };

  useEffect(() => {
    if (!handle) return;
    handle.current = {
      scrollToY: (y) => {
        const el = ref.current;
        if (el) el.scrollTop = Math.max(0, y);
      },
      scrollTop: () => top,
      viewH: () => viewH,
      base: () => 0,
    };
  });

  let first = 0;
  let last = 0;
  if (count > 0) {
    first = Math.max(0, rowAt(offsets, count, top) - OVERSCAN);
    last = Math.min(count, rowAt(offsets, count, top + viewH) + 1 + OVERSCAN);
  }
  const offsetY = count > 0 ? offsets[first] - top : 0;

  const scroll = (
    <div className={`vs-scroll ${className ?? ""}`} ref={ref} onScroll={onScroll}>
      <div className="vs-content" style={{ height: contentH }}>
        <div className="vs-viewport" style={{ height: viewH }}>
          {children({ first, last, offsetY, viewH })}
        </div>
      </div>
    </div>
  );
  const markers = useMemo(() => {
    const buckets = new Map<number, { y: number; index: number }>();
    if (contentH <= viewH || !changes) return buckets;
    const trackHeight = Math.max(0, viewH - 5);
    changes.offsets.forEach((y, index) => {
      const bucket = Math.round(y / contentH * trackHeight / 5);
      if (!buckets.has(bucket)) buckets.set(bucket, { y, index });
    });
    return buckets;
  }, [changes, contentH, viewH]);

  if (!changes) return scroll;
  return (
    <div className="vs-with-markers">
      {scroll}
      {markers.size > 0 && (
        <div className="vs-change-track">
          {[...markers].map(([bucket, { y, index }]) => (
            <button
              key={index}
              type="button"
              className="vs-change-marker"
              style={{ top: Math.min(Math.max(0, viewH - 5), bucket * 5) }}
              aria-label={changes.label(index)}
              title={changes.label(index)}
              onClick={() => {
                if (ref.current) ref.current.scrollTop = Math.max(0, y - viewH / 4);
              }}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function EmbeddedScroller({
  offsets,
  count,
  handle,
  className,
  embed,
  children,
}: {
  offsets: ArrayLike<number>;
  count: number;
  handle?: RefObject<VirtualHandle | null>;
  className?: string;
  embed: EmbedScroll;
  children: (r: VRange) => ReactNode;
}) {
  const content = useRef<HTMLDivElement>(null);
  const total = offsets[count] ?? 0;
  const contentH = total + BOTTOM_PAD;
  // top: row-space y at the top of the sticky viewport; shown: the block is within the visible part
  const [view, setView] = useState({ top: 0, viewH: 0, shown: false, base: 0 });
  const raf = useRef(0);
  const { el, stickyTop } = embed;

  const measure = useCallback(() => {
    const c = content.current;
    if (!c) return;
    const er = el.getBoundingClientRect();
    const cr = c.getBoundingClientRect();
    const base = cr.top - er.top + el.scrollTop;
    const viewH = Math.max(0, Math.min(el.clientHeight - stickyTop, contentH));
    const top = Math.min(Math.max(0, el.scrollTop + stickyTop - base), Math.max(0, contentH - viewH));
    const shown = cr.bottom > er.top + stickyTop && cr.top < er.bottom;
    setView((v) => (v.top === top && v.viewH === viewH && v.shown === shown && v.base === base ? v : { top, viewH, shown, base }));
  }, [el, stickyTop, contentH]);

  useLayoutEffect(() => {
    measure();
    const onScroll = () => {
      cancelAnimationFrame(raf.current);
      raf.current = requestAnimationFrame(measure);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    const ro = new ResizeObserver(onScroll);
    ro.observe(el);
    if (content.current) ro.observe(content.current);
    // moved into / out of view without a scroll or a size change of its own (a file above was folded)
    const io = new IntersectionObserver(onScroll, { root: el });
    if (content.current) io.observe(content.current);
    return () => {
      el.removeEventListener("scroll", onScroll);
      ro.disconnect();
      io.disconnect();
      cancelAnimationFrame(raf.current);
    };
  }, [el, measure]);

  useEffect(() => {
    if (!handle) return;
    handle.current = {
      scrollToY: (y) => {
        const c = content.current;
        if (!c) return;
        const base = c.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
        el.scrollTop = Math.max(0, base + y - stickyTop);
      },
      scrollTop: () => view.top,
      viewH: () => view.viewH,
      base: () => view.base,
    };
  });

  let first = 0;
  let last = 0;
  if (count > 0 && view.shown) {
    first = Math.max(0, rowAt(offsets, count, view.top) - OVERSCAN);
    last = Math.min(count, rowAt(offsets, count, view.top + view.viewH) + 1 + OVERSCAN);
  }
  const offsetY = count > 0 ? offsets[first] - view.top : 0;
  return (
    <div className={`vs-embedded ${className ?? ""}`}>
      <div className="vs-content" ref={content} style={{ height: contentH }}>
        <div className="vs-viewport" style={{ height: view.viewH, top: stickyTop }}>
          {children({ first, last, offsetY, viewH: view.viewH })}
        </div>
      </div>
    </div>
  );
}
