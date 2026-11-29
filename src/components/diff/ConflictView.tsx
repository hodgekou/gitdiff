// Conflicted file (unmerged path): the working-tree file with its conflict markers, our / their sides
// tinted. `git diff` on an unmerged path is a combined diff ("diff --cc") that cannot be hunk-staged, so
// conflicts are shown (and resolved) as whole files.
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { LoaderCircle } from "lucide-react";
import { git, errMsg, type Conflict, type Operation } from "../../api/git";
import { useRepos } from "../../store/repo";
import { ConflictPart, conflictRegions, visualWidth } from "../../lib/diff";
import { Code, MAX_DISPLAY_CHARS, charWidth, lineHeight, useHighlighted } from "./Code";
import { VirtualScroller, prefixOffsets, type VirtualHandle } from "./Virtual";
import { splitLines } from "./FileView";
import type { DiffNav } from "./DiffBody";

/**
 * What git's "ours" / "theirs" (stage 2 / stage 3, `checkout --ours/--theirs`) mean for the running
 * operation, in the user's terms. During a rebase they are swapped from the user's point of view: "ours"
 * is the branch being rebased onto, "theirs" is the user's own commit being replayed.
 */
export interface ConflictSides {
  ours: string;
  theirs: string;
}
export function conflictSides(op: Operation | null): ConflictSides {
  switch (op) {
    case "rebase":
      return { ours: "上游 (onto)", theirs: "你的提交" };
    case "merge":
      return { ours: "当前分支", theirs: "合并进来的分支" };
    case "cherry-pick":
      return { ours: "当前分支", theirs: "拣选的提交" };
    case "revert":
      return { ours: "当前分支", theirs: "还原改动" };
    case "am":
      return { ours: "当前分支", theirs: "补丁" };
    default:
      return { ours: "我们的", theirs: "他们的" };
  }
}

/** The repo's in-progress operation (read-only). */
export function useOperation(root: string): Operation | null {
  return useRepos((s) => s.repos[root]?.state?.operation ?? null);
}

/** One resolution button: `side` is what is passed to resolveWith (git checkout --ours / --theirs + add / rm). */
export interface ConflictAction {
  label: string;
  title: string;
  side: "ours" | "theirs";
}

/**
 * What each side did, from the porcelain XY of an unmerged entry (X = ours, Y = theirs; D deleted,
 * A added, U modified), and the matching resolution buttons. When one side has no version of the file,
 * choosing that side removes the file (backend: chosen stage missing → `git rm`), so those conflicts are
 * offered as "保留文件 / 删除文件" mapped onto the side that has / lacks the file.
 */
export function describeConflict(xy: string, sides: ConflictSides): { label: string; actions: ConflictAction[] } {
  const { ours: O, theirs: T } = sides;
  const use = (side: "ours" | "theirs"): ConflictAction => ({
    label: `使用${side === "ours" ? O : T}`,
    title: `git checkout --${side}（${side === "ours" ? O : T}的版本），并标记为已解决`,
    side,
  });
  const keep = (side: "ours" | "theirs", who: string): ConflictAction => ({
    label: "保留文件",
    title: `保留${who}的版本（git checkout --${side}），并标记为已解决`,
    side,
  });
  const remove = (side: "ours" | "theirs"): ConflictAction => ({
    label: "删除文件",
    title: `接受删除（${side === "ours" ? O : T}没有这个文件），并标记为已解决`,
    side,
  });
  switch (xy) {
    case "UU":
      return { label: "双方都修改了此文件", actions: [use("ours"), use("theirs")] };
    case "AA":
      return { label: "双方都添加了此文件", actions: [use("ours"), use("theirs")] };
    case "DU":
      return { label: `${O}删除了此文件，${T}修改了它`, actions: [keep("theirs", T), remove("ours")] };
    case "UD":
      return { label: `${O}修改了此文件，${T}删除了它`, actions: [keep("ours", O), remove("theirs")] };
    case "AU":
      return { label: `${O}添加了此文件（${T}没有这个文件）`, actions: [keep("ours", O), remove("theirs")] };
    case "UA":
      return { label: `${T}添加了此文件（${O}没有这个文件）`, actions: [keep("theirs", T), remove("ours")] };
    case "DD":
      return { label: "双方都删除了此文件", actions: [remove("ours")] };
    default:
      return { label: `冲突（${xy}）`, actions: [use("ours"), use("theirs")] };
  }
}

const PART_CLASS: Record<number, string> = {
  [ConflictPart.None]: "dv-ctx",
  [ConflictPart.Marker]: "dv-cf-marker",
  [ConflictPart.Ours]: "dv-cf-ours",
  [ConflictPart.Base]: "dv-cf-base",
  [ConflictPart.Theirs]: "dv-cf-theirs",
};

export default function ConflictView({
  root,
  conflict,
  showWs,
  refreshKey,
  navRef,
}: {
  root: string;
  conflict: Conflict;
  showWs: boolean;
  /** change to re-read the working tree file */
  refreshKey?: unknown;
  navRef?: RefObject<DiffNav | null>;
}) {
  const path = conflict.path;
  const deletedHere = conflict.xy === "DD";
  const sides = conflictSides(useOperation(root));
  const desc = describeConflict(conflict.xy, sides);
  const [state, setState] = useState<{ path: string; lines: string[] | null; error: string | null; binary: boolean } | null>(null);

  useEffect(() => {
    if (deletedHere) return;
    let alive = true;
    git
      .fileContent(root, null, path)
      .then((text) => {
        if (!alive) return;
        const binary = text.includes("\u0000");
        setState((prev) => {
          const lines = binary ? null : splitLines(text);
          if (prev && prev.path === path && prev.lines && lines && prev.lines.join("\n") === lines.join("\n")) return prev;
          return { path, lines, error: null, binary };
        });
      })
      .catch((e) => alive && setState({ path, lines: null, error: errMsg(e), binary: false }));
    return () => {
      alive = false;
    };
  }, [root, path, deletedHere, refreshKey]);

  const label = desc.label;
  const cur = state && state.path === path ? state : null;

  let body;
  if (deletedHere) body = <div className="dv-message">双方都删除了这个文件，工作区中也没有它。选择“删除文件”即可解决。</div>;
  else if (!cur)
    body = (
      <div className="empty">
        <LoaderCircle size={18} className="spin" />
        &nbsp;加载中…
      </div>
    );
  else if (cur.error)
    body = (
      <div className={`dv-message${conflict.xy === "DU" || conflict.xy === "UA" ? "" : " dv-error"}`}>
        {conflict.xy === "DU" || conflict.xy === "UA"
          ? `工作区中没有这个文件（${sides.ours}没有它）。可以选择“保留文件”或“删除文件”。`
          : `读取文件失败：${cur.error}`}
      </div>
    );
  else if (cur.binary || !cur.lines) body = <div className="dv-message">二进制文件，无法显示。请选择使用哪一方的版本。</div>;
  else return <ConflictLines lines={cur.lines} path={path} label={label} sides={sides} showWs={showWs} navRef={navRef} />;

  return (
    <>
      <ConflictBar label={label} count={null} sides={sides} />
      {body}
    </>
  );
}

function ConflictBar({ label, count, sides }: { label: string; count: number | null; sides: ConflictSides }) {
  return (
    <div className="dv-cf-bar">
      <span className="dv-cf-label">{label}</span>
      {count !== null && <span className="faint">{count > 0 ? `${count} 处冲突` : "没有冲突标记（可以标记为已解决）"}</span>}
      <span className="spacer" />
      <span className="dv-cf-legend">
        <span className="dv-cf-swatch dv-cf-ours" />
        {sides.ours}
      </span>
      <span className="dv-cf-legend">
        <span className="dv-cf-swatch dv-cf-base" />
        共同祖先
      </span>
      <span className="dv-cf-legend">
        <span className="dv-cf-swatch dv-cf-theirs" />
        {sides.theirs}
      </span>
    </div>
  );
}

function ConflictLines({
  lines,
  path,
  label,
  sides,
  showWs,
  navRef,
}: {
  lines: string[];
  path: string;
  label: string;
  sides: ConflictSides;
  showWs: boolean;
  navRef?: RefObject<DiffNav | null>;
}) {
  const lineH = lineHeight();
  const chW = charWidth();
  const handle = useRef<VirtualHandle | null>(null);
  const tokens = useHighlighted(lines, path);
  const { parts, starts } = useMemo(() => conflictRegions(lines), [lines]);
  const offsets = useMemo(() => prefixOffsets(lines.length, () => lineH), [lines, lineH]);
  const { lnW, width } = useMemo(() => {
    let cols = 0;
    for (const l of lines) cols = Math.max(cols, visualWidth(l.length > MAX_DISPLAY_CHARS ? l.slice(0, MAX_DISPLAY_CHARS) : l));
    const lnW = Math.max(String(lines.length).length, 2) * chW + 18;
    return { lnW, width: lnW + cols * chW + 40 };
  }, [lines, chW]);

  // previous / next conflict
  useEffect(() => {
    if (!navRef) return;
    const targetY = (i: number) => Math.max(0, offsets[i] - (handle.current?.viewH() ?? 600) / 4);
    navRef.current = {
      next: () => {
        const top = handle.current?.scrollTop() ?? 0;
        const s = starts.find((x) => targetY(x) > top + 1);
        if (s !== undefined) handle.current?.scrollToY(targetY(s));
      },
      prev: () => {
        const top = handle.current?.scrollTop() ?? 0;
        let found: number | undefined;
        for (const x of starts) if (targetY(x) < top - 1) found = x;
        if (found !== undefined) handle.current?.scrollToY(targetY(found));
      },
    };
    return () => {
      navRef.current = null;
    };
  }, [navRef, starts, offsets]);

  // jump to the first conflict once
  const jumped = useRef(false);
  useEffect(() => {
    if (jumped.current || starts.length === 0) return;
    jumped.current = true;
    const id = requestAnimationFrame(() => {
      const vh = handle.current?.viewH() ?? 600;
      handle.current?.scrollToY(Math.max(0, offsets[starts[0]] - vh / 4));
    });
    return () => cancelAnimationFrame(id);
  }, [starts, offsets]);

  return (
    <>
      <ConflictBar label={label} count={starts.length} sides={sides} />
      <VirtualScroller offsets={offsets} count={lines.length} handle={handle} className={`dv-body dv-file dv-conflict${showWs ? " dv-showws" : ""}`}>
        {({ first, last, offsetY }) => (
          <div className="dv-pane">
            <div className="dv-pane-inner" style={{ minWidth: width, marginTop: offsetY }}>
              {lines.slice(first, last).map((l, k) => {
                const i = first + k;
                const part = parts[i];
                return (
                  <div key={i} className={`dv-row ${PART_CLASS[part]}`} style={{ height: lineH }}>
                    <div className="dv-gutter">
                      <span className="dv-ln" style={{ width: lnW }}>{i + 1}</span>
                    </div>
                    <div className="dv-code">
                      {/* marker lines are shown as plain text: highlighting would only mangle them */}
                      <Code text={l} tokens={part === ConflictPart.Marker ? null : tokens?.[i]} ws={showWs} />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </VirtualScroller>
    </>
  );
}
