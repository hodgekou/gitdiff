// Reusable changed-file list with Path / Tree modes, multi-select and hover actions.
// Long lists are virtualized (fixed row height) against the nearest scrolling ancestor, so the list can sit
// inside a larger scrolling panel (commit details) or fill its own scroll box (WIP sections).
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from "react";
import { ChevronDown, ChevronRight, Folder, List, ListTree } from "lucide-react";
import { buildTree, compactTree, type TreeNode } from "../../lib/tree";
import { splitPath } from "../../lib/format";
import { useSettings } from "../../store/settings";
import { useSelectAllTarget } from "../selectAll";
import { useT } from "../../i18n";
import { m } from "../../i18n/locales/panel";

export interface FileRow {
  path: string;
  oldPath?: string | null;
  status: string;
}

export interface RowAction<T> {
  label: string;
  title?: string;
  kind?: "ok" | "danger" | "neutral";
  run: (files: T[]) => void;
}

interface Props<T extends FileRow> {
  files: T[];
  /** Is this file the one whose diff is open in the center pane? */
  isActive?: (f: T) => boolean;
  /** Multi-selection (paths). Omit to disable multi-select. */
  selected?: Set<string>;
  onSelect?: (next: Set<string>) => void;
  onOpen?: (f: T) => void;
  onContextMenu?: (e: MouseEvent, f: T, targets: T[]) => void;
  /** Hover actions shown on file rows (and folder rows in tree mode, applied to all files below). */
  actions?: RowAction<T>[];
  empty?: ReactNode;
}

type Visible<T> =
  | { kind: "file"; depth: number; file: T }
  | { kind: "folder"; depth: number; node: TreeNode<T>; files: T[] };

function leaves<T>(n: TreeNode<T>): T[] {
  const out: T[] = [];
  const walk = (x: TreeNode<T>) => {
    if (x.item !== undefined) out.push(x.item);
    x.children.forEach(walk);
  };
  walk(n);
  return out;
}

// ---------------------------------------------------------------- virtualization

/** Lists up to this many rows are rendered completely. */
export const VIRTUAL_MIN = 200;
const OVERSCAN = 10;

let rowHCache = 0;
function rowHeight(): number {
  if (rowHCache) return rowHCache;
  const v = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--row-h"));
  rowHCache = v > 8 ? v : 28;
  return rowHCache;
}

function scrollParent(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const oy = getComputedStyle(p).overflowY;
    if (oy === "auto" || oy === "scroll" || oy === "overlay") return p;
  }
  return null;
}

/** [first, last) of the rows of `el` that intersect its scroll parent's viewport (+ overscan).
 *  Also used by the sidebar's long branch / tag lists. */
export function useVisibleRows(el: RefObject<HTMLDivElement | null>, count: number, rowH: number, enabled: boolean): [number, number] {
  const [range, setRange] = useState<[number, number]>(() => [0, Math.min(count, 60)]);
  const measure = useCallback(
    (list: HTMLElement, sp: HTMLElement) => {
      // native webview zoom: rects and clientHeight are all CSS px
      const top = list.getBoundingClientRect().top - sp.getBoundingClientRect().top;
      const from = Math.max(0, -top);
      const to = Math.max(0, -top + sp.clientHeight);
      const first = Math.max(0, Math.floor(from / rowH) - OVERSCAN);
      const last = Math.min(count, Math.ceil(to / rowH) + OVERSCAN);
      setRange((r) => (r[0] === first && r[1] === last ? r : [first, last]));
    },
    [count, rowH],
  );
  useLayoutEffect(() => {
    const list = el.current;
    if (!enabled || !list) return;
    const sp = scrollParent(list);
    if (!sp) {
      setRange([0, count]);
      return;
    }
    let raf = 0;
    const update = () => measure(list, sp);
    const onScroll = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(update);
    };
    update();
    sp.addEventListener("scroll", onScroll, { passive: true });
    const ro = new ResizeObserver(update);
    ro.observe(sp);
    ro.observe(list);
    return () => {
      cancelAnimationFrame(raf);
      sp.removeEventListener("scroll", onScroll);
      ro.disconnect();
    };
  }, [el, enabled, count, measure]);
  return enabled ? [Math.min(range[0], count), Math.min(range[1], count)] : [0, count];
}

export function PathTreeToggle() {
  const t = useT(m);
  const mode = useSettings((s) => s.fileListMode);
  const set = useSettings((s) => s.set);
  return (
    <div className="seg">
      <button className={mode === "path" ? "active" : ""} onClick={() => set({ fileListMode: "path" })} title={t("listByPath")}>
        <List size={16} /> {t("modePath")}
      </button>
      <button className={mode === "tree" ? "active" : ""} onClick={() => set({ fileListMode: "tree" })} title={t("listByTree")}>
        <ListTree size={16} /> {t("modeTree")}
      </button>
    </div>
  );
}

export default function FileList<T extends FileRow>({ files, isActive, selected, onSelect, onOpen, onContextMenu, actions, empty }: Props<T>) {
  const t = useT(m);
  const mode = useSettings((s) => s.fileListMode);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [anchor, setAnchor] = useState<string | null>(null);

  // the tree (and each folder's files) only depends on the file list; collapsing just re-flattens it
  const tree = useMemo(() => {
    if (mode !== "tree") return null;
    const nodes = compactTree(buildTree(files, (f) => f.path));
    const below = new Map<TreeNode<T>, T[]>();
    const walk = (n: TreeNode<T>) => {
      if (n.item !== undefined) return;
      below.set(n, leaves(n));
      n.children.forEach(walk);
    };
    nodes.forEach(walk);
    return { nodes, below };
  }, [files, mode]);

  // visible rows, flattened (only expanded folders contribute their children)
  const rows = useMemo<Visible<T>[]>(() => {
    if (!tree) return files.map((file) => ({ kind: "file" as const, depth: 0, file }));
    const out: Visible<T>[] = [];
    const walk = (nodes: TreeNode<T>[], depth: number) => {
      for (const n of nodes) {
        if (n.item !== undefined) {
          out.push({ kind: "file", depth, file: n.item });
        } else {
          out.push({ kind: "folder", depth, node: n, files: tree.below.get(n) ?? [] });
          if (!collapsed.has(n.path)) walk(n.children, depth + 1);
        }
      }
    };
    walk(tree.nodes, 0);
    return out;
  }, [files, tree, collapsed]);

  const listRef = useRef<HTMLDivElement>(null);
  // ⌘A / Ctrl+A after a click in the list selects all of its files (lists without multi-select: nothing)
  const selectAllRef = useSelectAllTarget(onSelect ? () => onSelect(new Set(files.map((f) => f.path))) : undefined, listRef);
  const rowH = rowHeight();
  const virtual = rows.length > VIRTUAL_MIN;
  const [first, last] = useVisibleRows(listRef, rows.length, rowH, virtual);

  if (files.length === 0) return <div className="fl-empty">{empty ?? t("noFiles")}</div>;

  const fileOrder = () => rows.flatMap((r) => (r.kind === "file" ? [r.file] : []));
  /** files an action / menu on `f` applies to: the whole multi-selection when `f` is part of it */
  const targetsOf = (f: T) => (selected && selected.has(f.path) && selected.size > 1 ? files.filter((x) => selected.has(x.path)) : [f]);

  const click = (e: MouseEvent, f: T) => {
    const multi = e.metaKey || e.ctrlKey;
    if (selected && onSelect && multi) {
      const next = new Set(selected);
      if (next.has(f.path)) next.delete(f.path);
      else next.add(f.path);
      onSelect(next);
      setAnchor(f.path);
      return;
    }
    if (selected && onSelect && e.shiftKey && anchor) {
      const order = fileOrder();
      const a = order.findIndex((x) => x.path === anchor);
      const b = order.findIndex((x) => x.path === f.path);
      if (a >= 0 && b >= 0) {
        const [lo, hi] = a < b ? [a, b] : [b, a];
        onSelect(new Set(order.slice(lo, hi + 1).map((x) => x.path)));
        return;
      }
    }
    onSelect?.(new Set([f.path]));
    setAnchor(f.path);
    onOpen?.(f);
  };

  const context = (e: MouseEvent, f: T) => {
    e.preventDefault();
    const targets = targetsOf(f);
    if (targets.length === 1 && onSelect) {
      onSelect(new Set([f.path]));
      setAnchor(f.path);
    }
    onContextMenu?.(e, f, targets);
  };

  // targets are resolved on click (not per rendered row)
  const renderActions = (targets: () => T[]) =>
    actions && actions.length > 0 ? (
      <span className="fl-actions">
        {actions.map((a) => (
          <button
            key={a.label}
            className={`fl-action${a.kind && a.kind !== "ok" ? " " + a.kind : ""}`}
            title={a.title}
            onClick={(e) => {
              e.stopPropagation();
              a.run(targets());
            }}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            {a.label}
          </button>
        ))}
      </span>
    ) : null;

  const pad = (depth: number) => ({ paddingLeft: 10 + depth * 16 });

  const shown = virtual ? rows.slice(first, last) : rows;
  return (
    <div className="fl" ref={selectAllRef} style={virtual ? { height: rows.length * rowH, boxSizing: "content-box" } : undefined}>
      {virtual && <div style={{ height: first * rowH }} />}
      {shown.map((r) => {
        if (r.kind === "folder") {
          const open = !collapsed.has(r.node.path);
          return (
            <div
              key={"d:" + r.node.path}
              className="fl-row fl-folder"
              style={pad(r.depth)}
              title={r.node.path + "/"}
              onClick={() => {
                const next = new Set(collapsed);
                if (open) next.add(r.node.path);
                else next.delete(r.node.path);
                setCollapsed(next);
              }}
            >
              <span className="fl-chevron">{open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}</span>
              <Folder size={16} className="fl-folder-icon" />
              <span className="fl-label">
                <span className="fl-name">{r.node.name}</span>
              </span>
              <span className="fl-count">{r.files.length}</span>
              {renderActions(() => r.files)}
            </div>
          );
        }
        const f = r.file;
        const [dir, name] = splitPath(f.path);
        const active = isActive?.(f) ?? false;
        const sel = selected?.has(f.path) ?? false;
        const st = f.status || "M";
        return (
          <div
            key={"f:" + f.path}
            className={`fl-row${active ? " active" : ""}${sel && !active ? " selected" : ""}`}
            style={pad(r.depth + (mode === "tree" ? 1 : 0))}
            title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
            onClick={(e) => click(e, f)}
            onContextMenu={(e) => context(e, f)}
          >
            <span className={`st st-${st}`}>{st}</span>
            <span className="fl-label">
              {mode === "path" && dir && <span className="fl-dir">{dir}</span>}
              <span className="fl-name">{name}</span>
              {f.oldPath && <span className="fl-old">← {f.oldPath}</span>}
            </span>
            {renderActions(() => targetsOf(f))}
          </div>
        );
      })}
    </div>
  );
}
