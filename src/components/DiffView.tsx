// Center-pane file viewer: diff (unified / split, changed hunks or full file) with hunk & line staging,
// plus File View, Blame and History of the file. Reads the active repo's center.target.
//
// Layout: a header (status, path, Staged / Unstaged badge, the one primary action, close) and ONE toolbar
// row: [Diff | File | Blame | History] [Unified | Split] [Changes | Full]  ···  [↑] [↓] [editor] [⋯].
// The toolbar never scrolls: it collapses by pane width instead (see Tier).
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject } from "react";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  Columns2,
  Ellipsis,
  Maximize,
  FileDiff,
  FileText,
  FoldVertical,
  History as HistoryIcon,
  Rows3,
  UnfoldVertical,
  SquarePen,
  UserRound,
  X,
} from "lucide-react";
import { git, errMsg, type Conflict, type WorkStatus } from "../api/git";
import { useRepos, useStatusTick, type DiffTarget } from "../store/repo";
import { useSettings, type DiffLayout, type DiffMode, type DiffRange } from "../store/settings";
import { DIFF_CONTEXT_CHOICES } from "../lib/settingsSchema";
import { resolveWith, stageFiles, unstageFiles } from "../store/ops";
import { willDeleteFile } from "../lib/conflictPlan";
import { m as pm } from "../i18n/locales/panel";
import { confirmDialog, showMenu, toast, type MenuItem } from "./ui";
import { openInEditor, useChosenEditor } from "../store/editors";
import { editorIcon, editorPickItems } from "./editorMenu";
import { formatKeys, isMac, isTyping } from "./shortcuts";
import { shortSha, splitPath } from "../lib/format";
import { conflictRegions } from "../lib/diff";
import { isImeKey } from "../lib/keys";
import { withOldPaths } from "../lib/paths";
import { useT } from "../i18n";
import { m } from "../i18n/locales/diff";
import DiffBody, { targetKey, type DiffNav } from "./diff/DiffBody";
import FileView, { splitLines } from "./diff/FileView";
import ConflictView, { conflictSides, describeConflict, useOperation } from "./diff/ConflictView";
import BlameView from "./diff/BlameView";
import HistoryView from "./diff/HistoryView";
import "../styles/diff.css";

type View = "diff" | "file" | "blame" | "history";
type MsgKey = Parameters<typeof m.t>[0];

const VIEWS: { view: View; label: MsgKey; tip: MsgKey; icon: typeof Rows3 }[] = [
  { view: "diff", label: "viewDiff", tip: "viewDiffTip", icon: FileDiff },
  { view: "file", label: "viewFile", tip: "viewFileTip", icon: FileText },
  { view: "blame", label: "viewBlame", tip: "viewBlameTip", icon: UserRound },
  { view: "history", label: "viewHistory", tip: "viewHistoryTip", icon: HistoryIcon },
];

const LAYOUTS: { value: DiffLayout; label: MsgKey; tip: MsgKey; icon: typeof Rows3 }[] = [
  { value: "unified", label: "layoutUnified", tip: "layoutUnifiedTip", icon: Rows3 },
  { value: "split", label: "layoutSplit", tip: "layoutSplitTip", icon: Columns2 },
];
const RANGES: { value: DiffRange; label: MsgKey; tip: MsgKey; icon: typeof Rows3 }[] = [
  { value: "hunks", label: "rangeHunks", tip: "rangeHunksTip", icon: FoldVertical },
  { value: "full", label: "rangeFull", tip: "rangeFullTip", icon: UnfoldVertical },
];

/**
 * Toolbar density by pane width (px). The thresholds leave room for the longest labels of both languages:
 *  - full:   view labels + layout as a 3-button segmented control
 *  - labels: view labels + layout as a dropdown
 *  - icons:  view icons only + layout dropdown
 *  - tiny:   view icons only; layout and prev / next live in the "⋯" menu
 */
type Tier = "full" | "labels" | "icons" | "tiny";
function tierFor(width: number): Tier {
  if (width >= 868) return "full";
  if (width >= 644) return "labels";
  if (width >= 416) return "icons";
  return "tiny";
}

/** Width of an element, live (ResizeObserver). 0 until measured. */
function useWidth(ref: RefObject<HTMLElement | null>): number {
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setW(el.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const cr = entries[entries.length - 1]?.contentRect;
      if (cr) setW(cr.width);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return w;
}

/**
 * Props for a button that opens a menu right below itself (click or Enter / Space). A second click while
 * its menu is open just closes it: the menu closes on any mousedown, so remember whether one was open then.
 */
function useMenuButton(items: () => MenuItem[]) {
  const wasOpen = useRef(false);
  return {
    "aria-haspopup": "menu" as const,
    onMouseDown: () => {
      wasOpen.current = !!document.querySelector(".menu");
    },
    onClick: (e: ReactMouseEvent<HTMLElement>) => {
      const reopen = !wasOpen.current;
      wasOpen.current = false;
      if (!reopen) return;
      const r = e.currentTarget.getBoundingClientRect();
      showMenu({ clientX: r.left, clientY: r.bottom + 4, preventDefault: () => e.preventDefault(), stopPropagation: () => e.stopPropagation() }, items());
    },
  };
}

const checkIcon = (on: boolean) => (on ? <Check size={16} /> : undefined);

export type ZenControls = { zen: boolean; toggleZen: () => void };

export default function DiffView(zenControls: ZenControls) {
  const t = useT(m);
  const root = useRepos((s) => s.active);
  const target = useRepos((s) => {
    const r = s.active ? s.repos[s.active] : null;
    return r && r.center.kind === "diff" ? r.center.target : null;
  });
  if (!root || !target) return <div className="empty">{t("noFile")}</div>;
  // keyed per repo + file: the File / Blame / History mode must not leak to another tab or file
  return <DiffViewInner key={root + "\u0000" + targetKey(target)} root={root} target={target} {...zenControls} />;
}

/**
 * The target with its status refreshed from the live repo status: e.g. an untracked file ("?") becomes
 * "M" once part of it is staged, so the next diff is a normal index diff instead of --no-index.
 */
function liveTarget(
  target: DiffTarget,
  status: WorkStatus | null,
): { target: DiffTarget; gone: boolean; conflict: Conflict | null; submodule: string | null } {
  if (!status || target.source === "commit") return { target, gone: false, conflict: null, submodule: null };
  // Unmerged paths are only listed in status.conflicted (never in staged / unstaged).
  const conflict = status.conflicted.find((c) => c.path === target.path) ?? null;
  if (conflict) {
    if (target.source === "unstaged" && target.status === "U" && !target.oldPath) return { target, gone: false, conflict, submodule: null };
    return { target: { source: "unstaged", path: target.path, oldPath: null, status: "U" }, gone: false, conflict, submodule: null };
  }
  const list = target.source === "staged" ? status.staged : status.unstaged;
  const hit = list.find((f) => f.path === target.path);
  // no longer changed in this source (staged / unstaged / discarded): nothing to diff
  if (!hit) return { target, gone: true, conflict: null, submodule: null };
  const submodule = hit.submodule ?? null;
  if (hit.status === target.status && (hit.oldPath ?? null) === (target.oldPath ?? null)) return { target, gone: false, conflict: null, submodule };
  return { target: { ...target, status: hit.status, oldPath: hit.oldPath ?? target.oldPath ?? null }, gone: false, conflict: null, submodule };
}

function DiffViewInner({ root, target: selected, zen, toggleZen }: { root: string; target: DiffTarget } & ZenControls) {
  const t = useT(m);
  const zoom = useSettings((s) => s.zoom);
  const status = useRepos((s) => s.repos[root]?.status ?? null);
  const live = useMemo(() => liveTarget(selected, status), [selected, status]);
  const target = live.target;
  const conflict = live.conflict;
  const closeDiff = useRepos((s) => s.closeDiff);
  // narrow selectors: the settings store also holds splitter sizes etc. that change while dragging
  const diffLayout = useSettings((s) => s.diffLayout);
  const diffRange = useSettings((s) => s.diffRange);
  const diffContext = useSettings((s) => s.diffContext);
  const diffMode: DiffMode = useMemo(() => ({ layout: diffLayout, range: diffRange, context: diffContext }), [diffLayout, diffRange, diffContext]);
  const showWhitespace = useSettings((s) => s.showWhitespace);
  const ignoreWhitespace = useSettings((s) => s.ignoreWhitespace);
  const set = useSettings((s) => s.set);
  const operation = useOperation(root);
  const conflictDesc = conflict ? describeConflict(conflict.xy, conflictSides(operation)) : null;
  // the last loaded diff was not valid UTF-8 (reported by DiffBody)
  const [lossy, setLossy] = useState(false);
  const [view, setView] = useState<View>("diff");
  const [acting, setActing] = useState(false);
  const navRef = useRef<DiffNav | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const width = useWidth(rootRef);
  // before the first measurement assume a roomy pane (avoids a flash of the "⋯"-only layout)
  const tier = tierFor(width || 1000);
  const close = () => closeDiff(root);

  const working = target.source !== "commit";
  const untracked = target.source === "unstaged" && target.status === "?";
  // conflicted files show the working-tree file with its markers in both File and Diff view
  const conflictView = !!conflict && (view === "diff" || view === "file");
  // working-tree diffs re-fetch whenever the repo status refreshes (after staging, fs changes, ...), even
  // if no file changed its status letter (partial staging, editing an already modified file)
  const statusTick = useStatusTick((s) => s.ticks[root] ?? 0);
  const refreshKey = working ? statusTick : null;

  const diffLike = !conflictView && (view === "diff" || view === "history");
  const canNav = diffLike || conflictView;
  const prevLabel = conflictView ? t("prevConflict") : t("prevChange");
  const nextLabel = conflictView ? t("nextConflict") : t("nextChange");
  const prevKeys = `${formatKeys(["alt", "↑"])} / ${formatKeys(["shift", "F7"])}`;
  const nextKeys = `${formatKeys(["alt", "↓"])} / F7`;

  // Keyboard: Esc closes the diff view; ⌥/Alt+↑↓ and (Shift+)F7 jump to the previous / next change.
  // Not while a dialog / menu / text field has the keys.
  const canNavRef = useRef(canNav);
  canNavRef.current = canNav;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isImeKey(e)) return;
      if (isTyping(e.target)) return;
      if (document.querySelector(".dialog-backdrop, .pr-modal-backdrop, .menu")) return;
      if (e.key === "Escape") {
        if (e.repeat) return;
        if (zen) toggleZen();
        else closeDiff(root);
        return;
      }
      if ((e.key === "f" || e.key === "F") && !e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
        e.preventDefault();
        const cur = useSettings.getState().diffRange;
        set({ diffRange: cur === "full" ? "hunks" : "full" });
        return;
      }
      const altArrow = e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && (e.key === "ArrowUp" || e.key === "ArrowDown");
      const f7 = e.key === "F7" && !e.altKey && !e.metaKey && !e.ctrlKey;
      if (!altArrow && !f7) return;
      e.preventDefault();
      if (!canNavRef.current) return;
      const back = altArrow ? e.key === "ArrowUp" : e.shiftKey;
      if (back) navRef.current?.prev();
      else navRef.current?.next();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [root, closeDiff, zen, toggleZen]);

  // History is per file; blame of an untracked file is impossible (and of an unmerged one unreliable)
  useEffect(() => {
    if (untracked && (view === "blame" || view === "history")) setView("diff");
    else if (conflict && view === "blame") setView("diff");
  }, [untracked, conflict, view]);

  const primary = async () => {
    setActing(true);
    try {
      // Renames / copies: both sides (see withOldPaths).
      if (target.source === "unstaged") await stageFiles(root, withOldPaths([target]));
      else if (target.source === "staged") await unstageFiles(root, withOldPaths([target]));
    } finally {
      setActing(false);
    }
  };

  // conflict resolution (one git command at a time; the ops queue serializes anyway)
  const resolve = async (side: "ours" | "theirs") => {
    if (conflict && willDeleteFile(conflict.xy, side)) {
      const sides = conflictSides(operation);
      const sideName = side === "ours" ? sides.ours : sides.theirs;
      const ok = await confirmDialog({
        title: pm.t("resolveConfirmTitle"),
        message: pm.t("resolveConfirmDeleteOne", { side: sideName, path: target.path }),
        okText: t("deleteFile"),
        danger: true,
      });
      if (!ok) return;
    }
    setActing(true);
    try {
      await resolveWith(root, target.path, side);
    } finally {
      setActing(false);
    }
  };
  const markResolved = async () => {
    setActing(true);
    try {
      let left = 0;
      let readFailed = false;
      if (conflict?.xy !== "DD") {
        try {
          left = conflictRegions(splitLines(await git.fileContent(root, null, target.path))).starts.length;
        } catch {
          readFailed = !conflict || !/D/.test(conflict.xy);
        }
      }
      if (left > 0) {
        const ok = await confirmDialog({
          title: t("markResolved"),
          message: t("markResolvedConfirm", { path: target.path, n: left }),
          okText: t("markResolved"),
        });
        if (!ok) return;
      } else if (readFailed) {
        const ok = await confirmDialog({
          title: t("markResolved"),
          message: pm.t("markResolvedUnchecked", { path: target.path }),
          okText: t("markResolved"),
        });
        if (!ok) return;
      }
      await stageFiles(root, [target.path]);
    } finally {
      setActing(false);
    }
  };

  const canEditFile = working && target.status !== "D" && conflict?.xy !== "DD";
  const editFile = () => git.openFile(root, target.path).catch((e) => toast.error(errMsg(e)));
  const { choice } = useChosenEditor(root);
  const editor = choice?.editor ?? null;
  // a deleted file (or a submodule directory) has nothing to open
  const ideBlocked = target.status === "D" || conflict?.xy === "DD" || !!live.submodule;
  /** line in view / selected, only where the diff shows the working-tree side's line numbers */
  const currentLine = () => (view === "diff" && !conflictView ? (navRef.current?.line?.() ?? undefined) : undefined);
  const openInIde = () => void openInEditor(root, { path: target.path, line: currentLine() });
  const ideTitle = ideBlocked
    ? live.submodule
      ? t("openSubmodule")
      : t("openDeleted")
    : editor
      ? `${t("openInTip", { editor: editor.name })}${editor.supportsLine ? t("openInLineTip") : ""}\n${t("openInRightClick")}`
      : t("noEditor");

  const [dir, name] = splitPath(target.path);
  const sourceBadge =
    target.source === "unstaged"
      ? { text: t("badgeUnstaged"), tip: t("badgeUnstagedTip") }
      : target.source === "staged"
        ? { text: t("badgeStaged"), tip: t("badgeStagedTip") }
        : { text: shortSha(target.sha ?? ""), tip: t("badgeCommitTip", { sha: target.sha ?? "" }) };

  // ---- view switcher (one segmented control)
  const viewDisabled = (v: View): string | null => {
    if (v === "blame" && untracked) return t("untrackedNoHistory");
    if (v === "blame" && conflict) return t("conflictNoBlame");
    if (v === "history" && untracked) return t("untrackedNoHistory");
    return null;
  };
  const iconsOnly = tier === "icons" || tier === "tiny";

  // ---- diff options (layout × range, context lines): only meaningful where a diff is shown
  const showModes = diffLike;
  // narrowest pane: diff options + prev / next move into "⋯"
  const tiny = tier === "tiny";
  const curLayout = LAYOUTS.find((x) => x.value === diffLayout) ?? LAYOUTS[0];
  const curRange = RANGES.find((x) => x.value === diffRange) ?? RANGES[0];
  const contextItem = (): MenuItem => ({
    label: t("contextGroup"),
    icon: <FoldVertical size={16} />,
    disabled: diffRange !== "hunks",
    submenu: DIFF_CONTEXT_CHOICES.map(
      (n): MenuItem => ({ label: t("contextLines", { n }), icon: checkIcon(diffContext === n), onClick: () => set({ diffContext: n }) }),
    ),
  });
  const modeItems = (): MenuItem[] => [
    ...LAYOUTS.map(({ value, label, icon: Icon }): MenuItem => ({
      label: t(label),
      icon: diffLayout === value ? <Check size={16} /> : <Icon size={16} />,
      onClick: () => set({ diffLayout: value }),
    })),
    "sep",
    ...RANGES.map(({ value, label, icon: Icon }): MenuItem => ({
      label: t(label),
      icon: diffRange === value ? <Check size={16} /> : <Icon size={16} />,
      onClick: () => set({ diffRange: value }),
    })),
    contextItem(),
  ];

  // ---- "⋯": less-used actions (+ whatever the current width pushed out of the row)
  const wsActive = ignoreWhitespace && diffLike;
  const moreItems = (): MenuItem[] => {
    const items: MenuItem[] = [];
    if (tiny && canNav) {
      items.push(
        { label: prevLabel, icon: <ArrowUp size={16} />, hint: prevKeys, onClick: () => navRef.current?.prev() },
        { label: nextLabel, icon: <ArrowDown size={16} />, hint: nextKeys, onClick: () => navRef.current?.next() },
        "sep",
      );
    }
    if (tiny) items.push({ label: t("zenMode"), icon: checkIcon(zen), onClick: toggleZen }, "sep");
    if (tiny && showModes) items.push(...modeItems(), "sep");
    else if (tier === "full" && showModes) items.push(contextItem(), "sep");
    items.push(
      { label: t("showWs"), icon: checkIcon(showWhitespace), hint: "¶", onClick: () => set({ showWhitespace: !showWhitespace }) },
      {
        label: t("ignoreWs"),
        icon: checkIcon(ignoreWhitespace),
        disabled: !diffLike,
        onClick: () => set({ ignoreWhitespace: !ignoreWhitespace }),
      },
    );
    const fileItems: MenuItem[] = [];
    if (canEditFile) fileItems.push({ label: t("editFile"), icon: <SquarePen size={16} />, onClick: editFile });
    if (!ideBlocked) {
      const picks = editorPickItems(root, { path: target.path, line: currentLine() });
      if (picks.length) fileItems.push({ label: t("openWith"), icon: editorIcon(16), submenu: picks });
    }
    if (fileItems.length) items.push("sep", ...fileItems);
    return items;
  };

  const modeMenu = useMenuButton(modeItems);
  const moreMenu = useMenuButton(moreItems);

  let body: ReactNode;
  if (conflictView && conflict)
    body = <ConflictView root={root} conflict={conflict} showWs={showWhitespace} refreshKey={refreshKey} navRef={navRef} />;
  else if (view === "file") body = <FileView root={root} target={target} showWs={showWhitespace} refreshKey={refreshKey} />;
  else if (view === "blame") body = <BlameView root={root} target={target} showWs={showWhitespace} refreshKey={refreshKey} />;
  else if (view === "history")
    body = <HistoryView root={root} target={target} mode={diffMode} showWs={showWhitespace} ignoreWs={ignoreWhitespace} navRef={navRef} />;
  else if (live.gone)
    body = (
      <div className="dv-message">
        <div>{selected.status === "U" ? t("conflictResolvedNoChanges") : t("noChanges")}</div>
        <button className="btn btn-sm" onClick={close}>
          {t("close")}
        </button>
      </div>
    );
  else
    body = (
      <DiffBody
        key={targetKey(target)}
        root={root}
        target={target}
        mode={diffMode}
        showWs={showWhitespace}
        ignoreWs={ignoreWhitespace}
        staging={working}
        submodule={live.submodule}
        refreshKey={refreshKey}
        navRef={navRef}
        onClose={close}
        onLossy={setLossy}
      />
    );

  const lossyShown = lossy && !conflictView && view === "diff" && !live.gone;
  const renamed = !!target.oldPath && target.oldPath !== target.path;

  return (
    <div className={`dv dv-tier-${tier}`} ref={rootRef}>
      <div className="dv-header" data-tauri-drag-region={zen || undefined} style={zen && isMac ? { paddingLeft: 78 / zoom, minHeight: 38 / zoom } : undefined}>
        <span className={`st st-${target.status}`} title={t("statusTip", { status: target.status })}>
          {target.status}
        </span>
        <div className="dv-path ellipsis" title={renamed ? `${target.oldPath} → ${target.path}` : target.path}>
          {renamed && <span className="muted">{target.oldPath} → </span>}
          <span className="muted">{dir}</span>
          <span className="dv-name">{name}</span>
        </div>
        {/* a conflicted file is always an unstaged working-tree file: the badge would say nothing */}
        {!conflict && (
          <span className={`dv-src dv-src-${target.source}`} title={sourceBadge.tip}>
            {sourceBadge.text}
          </span>
        )}
        <span className="spacer" data-tauri-drag-region={zen || undefined} />
        {live.submodule ? (
          <span className="dv-encoding dv-encoding-note">{t("submodule")}</span>
        ) : lossyShown ? (
          <span className="dv-encoding dv-encoding-note" title={t("nonUtf8Tip")}>
            {t("nonUtf8")}
          </span>
        ) : (
          <span className="dv-encoding">UTF-8</span>
        )}
        {conflict && conflictDesc ? (
          <>
            {conflictDesc.actions.map((a) => (
              <button key={a.label + a.side} className="btn dv-hbtn" disabled={acting} onClick={() => resolve(a.side)} title={a.title}>
                <span className="ellipsis">{a.label}</span>
              </button>
            ))}
            <button className="btn btn-ok dv-hbtn" disabled={acting} onClick={markResolved} title={t("markResolvedTip")}>
              <span className="ellipsis">{t("markResolved")}</span>
            </button>
          </>
        ) : (
          target.source === "unstaged" &&
          !live.gone && (
            <button className="btn btn-ok dv-hbtn dv-hbtn-main" disabled={acting} onClick={primary}>
              <span className="ellipsis">{t("stageFile")}</span>
            </button>
          )
        )}
        {target.source === "staged" && !live.gone && (
          <button className="btn btn-danger-soft dv-hbtn dv-hbtn-main" disabled={acting} onClick={primary}>
            <span className="ellipsis">{t("unstageFile")}</span>
          </button>
        )}
        <button className="icon-btn dv-ibtn" title={t(zen ? "close" : "closeTip")} aria-label={t(zen ? "close" : "closeTip")} onClick={close}>
          <X size={16} />
        </button>
      </div>

      <div className="dv-toolbar" role="toolbar" aria-label={t("toolbar")}>
        <div className="seg dv-seg" role="group" aria-label={t("viewGroup")}>
          {VIEWS.map(({ view: v, label, tip, icon: Icon }) => {
            const why = viewDisabled(v);
            const active = view === v;
            return (
              <button
                key={v}
                className={active ? "active" : ""}
                aria-pressed={active}
                aria-label={t(label)}
                disabled={!!why}
                title={why ?? (iconsOnly ? `${t(label)} · ${t(tip)}` : t(tip))}
                onClick={() => setView(v)}
              >
                <Icon size={15} />
                {!iconsOnly && <span>{t(label)}</span>}
              </button>
            );
          })}
        </div>

        {showModes && !tiny && tier === "full" && (
          <>
            <div className="seg dv-seg" role="group" aria-label={t("layoutGroup")}>
              {LAYOUTS.map(({ value, label, tip, icon: Icon }) => (
                <button
                  key={value}
                  className={diffLayout === value ? "active" : ""}
                  aria-pressed={diffLayout === value}
                  aria-label={t(label)}
                  title={t(tip)}
                  onClick={() => set({ diffLayout: value })}
                >
                  <Icon size={15} />
                </button>
              ))}
            </div>
            <div className="seg dv-seg" role="group" aria-label={t("rangeGroup")}>
              {RANGES.map(({ value, label, tip, icon: Icon }) => (
                <button
                  key={value}
                  className={diffRange === value ? "active" : ""}
                  aria-pressed={diffRange === value}
                  aria-label={t(label)}
                  title={t(tip)}
                  onClick={() => set({ diffRange: value })}
                >
                  <Icon size={15} />
                  <span>{t(label)}</span>
                </button>
              ))}
            </div>
          </>
        )}
        {showModes && !tiny && tier !== "full" && (
          <button
            className="dv-tbtn dv-dropdown"
            {...modeMenu}
            aria-label={`${t("modeGroup")}: ${t(curLayout.label)} · ${t(curRange.label)}`}
            title={`${t(curLayout.tip)}\n${t(curRange.tip)}`}
          >
            <curLayout.icon size={15} />
            <curRange.icon size={15} />
            <ChevronDown size={12} className="dv-caret" />
          </button>
        )}

        {!tiny && (
          <div className="seg dv-seg">
            <button className={zen ? "active" : ""} aria-pressed={zen} aria-label={t("zenMode")}
              title={t(zen ? "exitZen" : "zenMode")} onClick={toggleZen}>
              <Maximize size={15} />
              {!iconsOnly && <span>{t("zenMode")}</span>}
            </button>
          </div>
        )}

        <span className="spacer" />

        {!tiny && (
          <>
            <button
              className="dv-tbtn"
              disabled={!canNav}
              onClick={() => navRef.current?.prev()}
              title={`${prevLabel} (${prevKeys})`}
              aria-label={prevLabel}
            >
              <ArrowUp size={16} />
            </button>
            <button
              className="dv-tbtn"
              disabled={!canNav}
              onClick={() => navRef.current?.next()}
              title={`${nextLabel} (${nextKeys})`}
              aria-label={nextLabel}
            >
              <ArrowDown size={16} />
            </button>
            <span className="dv-divider" aria-hidden />
          </>
        )}
        <button
          className="dv-tbtn"
          disabled={!editor || ideBlocked}
          onClick={() => openInIde()}
          onContextMenu={(e) => {
            if (ideBlocked) return;
            showMenu(e, editorPickItems(root, { path: target.path, line: currentLine() }));
          }}
          title={ideTitle}
          aria-label={editor && !ideBlocked ? t("openIn", { editor: editor.name }) : t("openInIde")}
        >
          {editorIcon(16)}
        </button>
        <button
          className={`dv-tbtn dv-more${wsActive ? " dv-flag" : ""}`}
          {...moreMenu}
          aria-label={t("more")}
          title={wsActive ? `${t("more")}\n${t("ignoreWsOnTip")}` : t("more")}
        >
          <Ellipsis size={16} />
        </button>
      </div>

      <div className="dv-main">{body}</div>
    </div>
  );
}
