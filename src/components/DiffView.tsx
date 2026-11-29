// Center-pane file viewer: diff in hunk / inline / split mode with hunk & line staging,
// plus File View, Blame and History of the file. Reads the active repo's center.target.
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Columns2, ListCollapse, Pencil, Pilcrow, Rows3, Space, X } from "lucide-react";
import { git, errMsg, type Conflict, type WorkStatus } from "../api/git";
import { useRepos, useStatusTick, type DiffTarget } from "../store/repo";
import { useSettings, type DiffMode } from "../store/settings";
import { resolveWith, stageFiles, unstageFiles } from "../store/ops";
import { confirmDialog, showMenu, toast } from "./ui";
import { openInEditor, useChosenEditor } from "../store/editors";
import { shortEditorName } from "../lib/editorChoice";
import { editorIcon, editorPickItems } from "./editorMenu";
import { shortSha, splitPath } from "../lib/format";
import { conflictRegions } from "../lib/diff";
import { withOldPaths } from "../lib/paths";
import DiffBody, { targetKey, type DiffNav } from "./diff/DiffBody";
import FileView, { splitLines } from "./diff/FileView";
import ConflictView, { conflictSides, describeConflict, useOperation } from "./diff/ConflictView";
import BlameView from "./diff/BlameView";
import HistoryView from "./diff/HistoryView";
import "../styles/diff.css";

type View = "diff" | "file" | "blame" | "history";

const MODES: { mode: DiffMode; title: string; icon: typeof Rows3 }[] = [
  { mode: "hunk", title: "Hunk View：只显示改动的块", icon: ListCollapse },
  { mode: "inline", title: "Inline View：整个文件的统一视图", icon: Rows3 },
  { mode: "split", title: "Split View：左右对比", icon: Columns2 },
];

export default function DiffView() {
  const root = useRepos((s) => s.active);
  const target = useRepos((s) => {
    const r = s.active ? s.repos[s.active] : null;
    return r && r.center.kind === "diff" ? r.center.target : null;
  });
  if (!root || !target) return <div className="empty">没有选择文件</div>;
  // keyed per repo + file: the File / Blame / History mode must not leak to another tab or file
  return <DiffViewInner key={root + "\u0000" + targetKey(target)} root={root} target={target} />;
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

function DiffViewInner({ root, target: selected }: { root: string; target: DiffTarget }) {
  const status = useRepos((s) => s.repos[root]?.status ?? null);
  const live = useMemo(() => liveTarget(selected, status), [selected, status]);
  const target = live.target;
  const conflict = live.conflict;
  const closeDiff = useRepos((s) => s.closeDiff);
  // narrow selectors: the settings store also holds splitter sizes etc. that change while dragging
  const diffMode = useSettings((s) => s.diffMode);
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
  const close = () => closeDiff(root);

  const working = target.source !== "commit";
  const untracked = target.source === "unstaged" && target.status === "?";
  // conflicted files show the working-tree file with its markers in both File and Diff view
  const conflictView = !!conflict && (view === "diff" || view === "file");
  // working-tree diffs re-fetch whenever the repo status refreshes (after staging, fs changes, ...), even
  // if no file changed its status letter (partial staging, editing an already modified file)
  const statusTick = useStatusTick((s) => s.ticks[root] ?? 0);
  const refreshKey = working ? statusTick : null;

  // Esc closes the diff view (unless a dialog / menu / text field has it)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if (document.querySelector(".dialog-backdrop, .menu")) return;
      closeDiff(root);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [root, closeDiff]);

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
      try {
        left = conflictRegions(splitLines(await git.fileContent(root, null, target.path))).starts.length;
      } catch {
        // deleted in the working tree / unreadable: nothing to check
      }
      if (left > 0) {
        const ok = await confirmDialog({
          title: "标记已解决",
          message: `${target.path} 中还有 ${left} 处冲突标记，确定要标记为已解决（暂存）吗？`,
          okText: "标记已解决",
        });
        if (!ok) return;
      }
      await stageFiles(root, [target.path]);
    } finally {
      setActing(false);
    }
  };

  const editFile = () => git.openFile(root, target.path).catch((e) => toast.error(errMsg(e)));
  const { choice } = useChosenEditor(root);
  const editor = choice?.editor ?? null;
  // a deleted file (or a submodule directory) has nothing to open
  const ideBlocked = target.status === "D" || conflict?.xy === "DD" || !!live.submodule;
  /** line in view / selected, only where the diff shows the working-tree side's line numbers */
  const currentLine = () => (view === "diff" && !conflictView ? (navRef.current?.line?.() ?? undefined) : undefined);
  const openInIde = () => void openInEditor(root, { path: target.path, line: currentLine() });

  const [dir, name] = splitPath(target.path);
  const badge = target.source === "unstaged" ? "Unstaged" : target.source === "staged" ? "Staged" : shortSha(target.sha ?? "");
  const diffLike = !conflictView && (view === "diff" || view === "history");
  const canNav = diffLike || conflictView;
  const toggle = (v: View) => setView((cur) => (cur === v ? "diff" : v));

  let body;
  if (conflictView && conflict)
    body = <ConflictView root={root} conflict={conflict} showWs={showWhitespace} refreshKey={refreshKey} navRef={navRef} />;
  else if (view === "file") body = <FileView root={root} target={target} showWs={showWhitespace} refreshKey={refreshKey} />;
  else if (view === "blame") body = <BlameView root={root} target={target} showWs={showWhitespace} refreshKey={refreshKey} />;
  else if (view === "history")
    body = <HistoryView root={root} target={target} mode={diffMode} showWs={showWhitespace} ignoreWs={ignoreWhitespace} navRef={navRef} />;
  else if (live.gone)
    body = (
      <div className="dv-message">
        <div>{selected.status === "U" ? "冲突已解决，没有未暂存的改动" : "没有改动"}</div>
        <button className="btn btn-sm" onClick={close}>
          关闭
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

  return (
    <div className="dv">
      <div className="dv-header">
        <span className={`st st-${target.status}`} title={`状态：${target.status}`}>
          {target.status}
        </span>
        <div className="dv-path ellipsis" title={target.oldPath && target.oldPath !== target.path ? `${target.oldPath} → ${target.path}` : target.path}>
          {target.oldPath && target.oldPath !== target.path && <span className="muted">{target.oldPath} → </span>}
          <span className="muted">{dir}</span>
          <span className="dv-name">{name}</span>
        </div>
        <span className="spacer" />
        {live.submodule ? (
          <span className="dv-encoding">子模块</span>
        ) : (
          <span className="dv-encoding" title={lossyShown ? "文件内容不是有效的 UTF-8，非法字节显示为 �" : undefined}>
            {lossyShown ? "非 UTF-8" : "UTF-8"}
          </span>
        )}
        {conflict && conflictDesc ? (
          <>
            {conflictDesc.actions.map((a) => (
              <button key={a.label + a.side} className="btn" disabled={acting} onClick={() => resolve(a.side)} title={a.title}>
                {a.label}
              </button>
            ))}
            <button className="btn btn-ok" disabled={acting} onClick={markResolved} title="暂存当前工作区的文件">
              标记已解决
            </button>
          </>
        ) : (
          target.source === "unstaged" &&
          !live.gone && (
            <button className="btn btn-ok" disabled={acting} onClick={primary}>
              Stage File
            </button>
          )
        )}
        {target.source === "staged" && !live.gone && (
          <button className="btn btn-danger-soft" disabled={acting} onClick={primary}>
            Unstage File
          </button>
        )}
        <button className="icon-btn" title="关闭 (Esc)" onClick={close}>
          <X size={18} />
        </button>
      </div>

      <div className="dv-toolbar">
        {working && target.status !== "D" && conflict?.xy !== "DD" && (
          <button className="btn btn-sm dv-edit" onClick={editFile} title="用默认程序打开这个文件">
            <Pencil size={15} />
            Edit this file
          </button>
        )}
        <button
          className="btn btn-sm"
          disabled={!editor || ideBlocked}
          onClick={() => openInIde()}
          onContextMenu={(e) => {
            if (ideBlocked) return;
            const line = currentLine();
            showMenu(e, editorPickItems(root, { path: target.path, line }));
          }}
          title={
            ideBlocked
              ? live.submodule ? "子模块请作为仓库单独打开" : "文件已删除，无法在编辑器中打开"
              : editor
                ? `在 ${editor.name} 中打开此文件${editor.supportsLine ? "，并跳到当前查看 / 选中的行" : ""}\n右键：选择其他编辑器`
                : "没有检测到编辑器 / IDE"
          }
        >
          {editorIcon(13)}
          {editor ? `在 ${shortEditorName(editor)} 中打开` : "在 IDE 中打开"}
        </button>
        <span className="spacer" />
        <span className={`dv-badge dv-badge-${target.source}`} title={target.source === "commit" ? target.sha : undefined}>
          {badge}
        </span>
        <div className="seg">
          <button className={view === "file" ? "active" : ""} onClick={() => setView("file")}>
            File View
          </button>
          <button className={view === "diff" ? "active" : ""} onClick={() => setView("diff")}>
            Diff View
          </button>
        </div>
        <span className="spacer" />
        <div className="seg">
          <button className={view === "blame" ? "active" : ""} disabled={untracked || !!conflict} onClick={() => toggle("blame")} title="逐行查看最后修改的提交">
            Blame
          </button>
          <button className={view === "history" ? "active" : ""} disabled={untracked} onClick={() => toggle("history")} title="这个文件的提交历史">
            History
          </button>
        </div>
        <div className="seg">
          <button disabled={!canNav} onClick={() => navRef.current?.prev()} title={conflictView ? "上一处冲突" : "上一处改动"}>
            <ArrowUp size={16} />
          </button>
          <button disabled={!canNav} onClick={() => navRef.current?.next()} title={conflictView ? "下一处冲突" : "下一处改动"}>
            <ArrowDown size={16} />
          </button>
        </div>
        <div className="seg">
          {MODES.map(({ mode, title, icon: Icon }) => (
            <button
              key={mode}
              className={diffMode === mode && diffLike ? "active" : ""}
              title={title}
              disabled={conflictView}
              onClick={() => {
                set({ diffMode: mode });
                if (!diffLike) setView("diff");
              }}
            >
              <Icon size={16} />
            </button>
          ))}
        </div>
        <div className="seg">
          <button className={showWhitespace ? "active" : ""} onClick={() => set({ showWhitespace: !showWhitespace })} title="显示空白字符 (¶)">
            <Pilcrow size={16} />
          </button>
          <button
            className={ignoreWhitespace ? "active" : ""}
            disabled={!diffLike}
            onClick={() => set({ ignoreWhitespace: !ignoreWhitespace })}
            title={ignoreWhitespace ? "忽略空白改动：开（此时不能按块 / 按行暂存）" : "忽略空白改动：关"}
          >
            <Space size={16} />
          </button>
        </div>
      </div>

      <div className="dv-main">{body}</div>
    </div>
  );
}
