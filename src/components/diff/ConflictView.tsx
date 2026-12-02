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
import { useCodeSelectAll } from "../selectAll";
import { splitLines } from "./FileView";
import type { DiffNav } from "./DiffBody";
import { useT } from "../../i18n";
import { cap, m } from "../../i18n/locales/diff";

/**
 * What git's "ours" / "theirs" (stage 2 / stage 3, `checkout --ours/--theirs`) mean for the running
 * operation, in the user's terms. During a rebase they are swapped from the user's point of view: "ours"
 * is the branch being rebased onto, "theirs" is the user's own commit being replayed.
 */
export interface ConflictSides {
  ours: string;
  theirs: string;
}
/** Side names in the current language (call during render of a component that uses `useT(m)`). */
export function conflictSides(op: Operation | null): ConflictSides {
  const t = m.t;
  switch (op) {
    case "rebase":
      return { ours: t("sideRebaseOurs"), theirs: t("sideRebaseTheirs") };
    case "merge":
      return { ours: t("sideCurrent"), theirs: t("sideMergeTheirs") };
    case "cherry-pick":
      return { ours: t("sideCurrent"), theirs: t("sideCherryPickTheirs") };
    case "revert":
      return { ours: t("sideCurrent"), theirs: t("sideRevertTheirs") };
    case "am":
      return { ours: t("sideCurrent"), theirs: t("sideAmTheirs") };
    default:
      return { ours: t("sideOurs"), theirs: t("sideTheirs") };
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
 * offered as "Keep File / Delete File" mapped onto the side that has / lacks the file.
 * Strings are in the current language (call during render of a component that uses `useT(m)`).
 */
export function describeConflict(xy: string, sides: ConflictSides): { label: string; actions: ConflictAction[] } {
  const t = m.t;
  const { ours, theirs } = sides;
  const name = (side: "ours" | "theirs") => (side === "ours" ? ours : theirs);
  const use = (side: "ours" | "theirs"): ConflictAction => ({
    label: t("useSide", { side: name(side) }),
    title: t("useSideTip", { flag: side, side: name(side) }),
    side,
  });
  const keep = (side: "ours" | "theirs"): ConflictAction => ({
    label: t("keepFile"),
    title: t("keepFileTip", { flag: side, side: name(side) }),
    side,
  });
  const remove = (side: "ours" | "theirs"): ConflictAction => ({
    label: t("deleteFile"),
    title: t("deleteFileTip", { side: name(side) }),
    side,
  });
  const label = (key: Parameters<typeof t>[0]) => cap(t(key, { ours, theirs, xy }));
  switch (xy) {
    case "UU":
      return { label: label("cfUU"), actions: [use("ours"), use("theirs")] };
    case "AA":
      return { label: label("cfAA"), actions: [use("ours"), use("theirs")] };
    case "DU":
      return { label: label("cfDU"), actions: [keep("theirs"), remove("ours")] };
    case "UD":
      return { label: label("cfUD"), actions: [keep("ours"), remove("theirs")] };
    case "AU":
      return { label: label("cfAU"), actions: [keep("ours"), remove("theirs")] };
    case "UA":
      return { label: label("cfUA"), actions: [keep("theirs"), remove("ours")] };
    case "DD":
      return { label: label("cfDD"), actions: [remove("ours")] };
    default:
      return { label: label("cfOther"), actions: [use("ours"), use("theirs")] };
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
  const t = useT(m);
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
  if (deletedHere) body = <div className="dv-message">{t("cfDeletedBoth", { action: t("deleteFile") })}</div>;
  else if (!cur)
    body = (
      <div className="empty">
        <LoaderCircle size={18} className="spin" />
        &nbsp;{t("loading")}
      </div>
    );
  else if (cur.error)
    body = (
      <div className={`dv-message${conflict.xy === "DU" || conflict.xy === "UA" ? "" : " dv-error"}`}>
        {conflict.xy === "DU" || conflict.xy === "UA"
          ? t("cfMissing", { ours: sides.ours, keep: t("keepFile"), remove: t("deleteFile") })
          : t("readFileFailed", { error: cur.error })}
      </div>
    );
  else if (cur.binary || !cur.lines) body = <div className="dv-message">{t("cfBinary")}</div>;
  else return <ConflictLines lines={cur.lines} path={path} label={label} sides={sides} showWs={showWs} navRef={navRef} />;

  return (
    <>
      <ConflictBar label={label} count={null} sides={sides} />
      {body}
    </>
  );
}

function ConflictBar({ label, count, sides }: { label: string; count: number | null; sides: ConflictSides }) {
  const t = useT(m);
  return (
    <div className="dv-cf-bar">
      <span className="dv-cf-label">{label}</span>
      {count !== null && <span className="faint">{count > 1 ? t("cfCount", { n: count }) : count === 1 ? t("cfCountOne") : t("cfNoMarkers")}</span>}
      <span className="spacer" />
      <span className="dv-cf-legend">
        <span className="dv-cf-swatch dv-cf-ours" />
        {cap(sides.ours)}
      </span>
      <span className="dv-cf-legend">
        <span className="dv-cf-swatch dv-cf-base" />
        {t("cfBase")}
      </span>
      <span className="dv-cf-legend">
        <span className="dv-cf-swatch dv-cf-theirs" />
        {cap(sides.theirs)}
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
  const [allSel, paneRef] = useCodeSelectAll<HTMLDivElement>(() => lines.join("\n"));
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
          <div className={`dv-pane${allSel ? " dv-allsel" : ""}`} ref={paneRef}>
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
