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
  scrollToY: (y: number) => void;
  scrollTop: () => number;
  viewH: () => number;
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
