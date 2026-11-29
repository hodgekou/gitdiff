// Working-directory panel: unstaged / staged / conflicted files + commit box.
import { useMemo, useState, type MouseEvent, type ReactNode } from "react";
import { ChevronDown, ChevronRight, Trash2, Plus, Minus, Undo2, Check, AlertTriangle } from "lucide-react";
import type { FileChange } from "../../api/git";
import { useRepos, type DiffTarget } from "../../store/repo";
import * as ops from "../../store/ops";
import { opAbortLabel, opCanContinue, opCanSkip, opLabel } from "../../lib/operation";
import { shortSha } from "../../lib/format";
import { withOldPaths } from "../../lib/paths";
import { showMenu, type MenuItem } from "../ui";
import FileList, { PathTreeToggle, type FileRow } from "./FileList";
import CommitBox from "./CommitBox";
import { fileItems, ignoreMenu } from "./fileMenu";

type Section = "unstaged" | "staged" | "conflicted";
interface ConflictRow extends FileRow {
  xy: string;
}

const EMPTY_SET = new Set<string>();

function SectionHead({
  open,
  onToggle,
  title,
  count,
  className,
  children,
}: {
  open: boolean;
  onToggle: () => void;
  title: string;
  count: number;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <div className="wip-section-head" onClick={onToggle}>
      {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
      <span className={`wip-section-title ${className ?? ""}`}>
        {title} <span className="faint">({count})</span>
      </span>
      <span onClick={(e) => e.stopPropagation()} style={{ display: "inline-flex", gap: 6 }}>
        {children}
      </span>
    </div>
  );
}

export default function WipPanel({ root }: { root: string }) {
  const status = useRepos((s) => s.repos[root]?.status ?? null);
  const state = useRepos((s) => s.repos[root]?.state ?? null);
  const center = useRepos((s) => s.repos[root]?.center);
  const busy = useRepos((s) => s.repos[root]?.busy ?? null);
  const openDiff = useRepos((s) => s.openDiff);

  const [sel, setSel] = useState<{ section: Section; paths: Set<string> } | null>(null);
  const [collapsed, setCollapsed] = useState<Record<Section, boolean>>({ unstaged: false, staged: false, conflicted: false });

  const unstaged = status?.unstaged ?? [];
  const staged = status?.staged ?? [];
  const conflicts = useMemo<ConflictRow[]>(
    () => (status?.conflicted ?? []).map((c) => ({ path: c.path, status: "U", xy: c.xy, oldPath: null })),
    [status],
  );
  const total = useMemo(
    () => new Set([...unstaged, ...staged, ...conflicts].map((f) => f.path)).size,
    [unstaged, staged, conflicts],
  );
  const stagedCount = useMemo(() => new Set(staged.map((f) => f.path)).size, [staged]);

  const target = center?.kind === "diff" ? center.target : null;
  const activeIn = (source: DiffTarget["source"]) => (f: FileRow) =>
    !!target && target.source === source && target.path === f.path;

  const selectedIn = (section: Section) => (sel?.section === section ? sel.paths : EMPTY_SET);
  const onSelect = (section: Section) => (paths: Set<string>) => setSel({ section, paths });
  const toggle = (section: Section) => setCollapsed((c) => ({ ...c, [section]: !c[section] }));

  const open = (source: "unstaged" | "staged") => (f: FileChange) =>
    openDiff(root, { source, path: f.path, oldPath: f.oldPath, status: f.status });

  const paths = (fs: FileRow[]) => [...new Set(fs.map((f) => f.path))];
  // Renames / copies: both sides, or half of the rename stays staged (old path as a deletion).
  const stage = (fs: FileRow[]) => {
    if (fs.length) void ops.stageFiles(root, withOldPaths(fs));
  };
  const unstage = (fs: FileRow[]) => {
    if (fs.length) void ops.unstageFiles(root, withOldPaths(fs));
  };
  const discard = (fs: FileChange[]) => ops.discardFiles(root, fs.map((f) => ({ path: f.path, status: f.status })));
  // One git command at a time: parallel checkouts race for .git/index.lock.
  const resolveAll = async (fs: FileRow[], side: "ours" | "theirs") => {
    for (const p of paths(fs)) {
      if (!(await ops.resolveWith(root, p, side))) break;
    }
  };
  // Empty path list = everything (the backend's fast path; long lists can exceed the Windows command line
  // limit). Not while a merge / rebase / … is in progress: "stage everything" would also mark the
  // conflicted files as resolved and a path-less reset would drop the operation state.
  const safeAll = conflicts.length === 0 && !state?.operation;
  const stageAll = () => {
    if (safeAll) void ops.stageFiles(root, []);
    else stage(unstaged);
  };
  const unstageAll = () => {
    if (safeAll) void ops.unstageFiles(root, []);
    else unstage(staged);
  };

  const many = (fs: FileRow[], one: string, n: string) => (fs.length > 1 ? `${n}（${fs.length} 个文件）` : one);

  const unstagedMenu = (e: MouseEvent, f: FileChange, targets: FileChange[]) => {
    const items: MenuItem[] = [
      { label: many(targets, "暂存", "暂存"), icon: <Plus size={14} />, onClick: () => stage(targets) },
      { label: many(targets, "丢弃改动", "丢弃改动"), icon: <Undo2 size={14} />, danger: true, onClick: () => discard(targets) },
      "sep",
      { label: "查看差异", onClick: () => open("unstaged")(f) },
    ];
    if (targets.length === 1) items.push(ignoreMenu(root, f.path));
    items.push("sep", ...fileItems(root, f.path, { existsOnDisk: f.status !== "D" }));
    showMenu(e, items);
  };

  const stagedMenu = (e: MouseEvent, f: FileChange, targets: FileChange[]) => {
    const items: MenuItem[] = [
      { label: many(targets, "取消暂存", "取消暂存"), icon: <Minus size={14} />, onClick: () => unstage(targets) },
      "sep",
      { label: "查看差异", onClick: () => open("staged")(f) },
      "sep",
      ...fileItems(root, f.path, { existsOnDisk: f.status !== "D" }),
    ];
    showMenu(e, items);
  };

  const conflictMenu = (e: MouseEvent, f: ConflictRow) => {
    const items: MenuItem[] = [
      { label: "使用我们的版本 (ours)", onClick: () => ops.resolveWith(root, f.path, "ours") },
      { label: "使用他们的版本 (theirs)", onClick: () => ops.resolveWith(root, f.path, "theirs") },
      { label: "标记已解决（暂存）", icon: <Check size={14} />, onClick: () => ops.stageFiles(root, [f.path]) },
      "sep",
      { label: "查看差异", onClick: () => openDiff(root, { source: "unstaged", path: f.path, status: "U" }) },
      "sep",
      ...fileItems(root, f.path, { existsOnDisk: !/D/.test(f.xy) }),
    ];
    showMenu(e, items);
  };

  const op = state?.operation ?? null;
  const branch = state?.head.branch;
  const headSha = state?.head.sha;
  // Unborn HEAD (sha null): discard-all is `git stash push`, which needs a commit.
  const unborn = !!state && !headSha;

  return (
    <div className="rp">
      <div className="rp-header">
        <button
          className="icon-btn"
          title={unborn ? "首次提交前无法丢弃全部改动" : "丢弃所有改动"}
          style={{ color: total > 0 && !unborn ? "var(--danger)" : undefined }}
          disabled={total === 0 || !!busy || unborn}
          onClick={() => ops.discardAll(root)}
        >
          <Trash2 size={16} />
        </button>
        <div className="rp-header-title">
          {total} file change{total === 1 ? "" : "s"} on{" "}
          {branch ? (
            <span className="rp-branch-chip" title={branch}>
              {branch}
            </span>
          ) : (
            <span className="rp-branch-chip" title="detached HEAD">
              HEAD{headSha ? ` (${shortSha(headSha)})` : ""}
            </span>
          )}
        </div>
        <span style={{ width: 26 }} />
      </div>

      {op && (
        <div className="rp-notice">
          <AlertTriangle size={14} style={{ color: "var(--warn)" }} />
          <span className="rp-notice-text">
            正在进行 {opLabel(op)}
            {op === "bisect" ? "" : conflicts.length > 0 ? `，还有 ${conflicts.length} 个冲突文件` : "，冲突已全部解决"}
          </span>
          {opCanContinue(op) && (
            <button className="btn btn-sm btn-primary" disabled={!!busy || conflicts.length > 0} onClick={() => ops.continueOp(root)} title={conflicts.length > 0 ? "请先解决所有冲突" : undefined}>
              继续
            </button>
          )}
          {opCanSkip(op) && (
            <button className="btn btn-sm" disabled={!!busy} onClick={() => ops.skipOp(root)}>
              跳过
            </button>
          )}
          <button className="btn btn-sm btn-danger-soft" disabled={!!busy} onClick={() => ops.abortOp(root)}>
            {opAbortLabel(op)}
          </button>
        </div>
      )}

      <div className="rp-toolbar">
        <span className="spacer" />
        <PathTreeToggle />
      </div>

      <div className="wip-body">
        {status === null && <div className="rp-loading">加载中…</div>}

        {conflicts.length > 0 && (
          <div className={`wip-section conflicts${collapsed.conflicted ? " collapsed" : ""}`}>
            <SectionHead open={!collapsed.conflicted} onToggle={() => toggle("conflicted")} title="冲突文件" count={conflicts.length} className="wip-conflict-title" />
            {!collapsed.conflicted && (
              <div className="wip-section-list">
                <FileList<ConflictRow>
                  files={conflicts}
                  isActive={(f) => !!target && target.source === "unstaged" && target.path === f.path}
                  selected={selectedIn("conflicted")}
                  onSelect={onSelect("conflicted")}
                  onOpen={(f) => openDiff(root, { source: "unstaged", path: f.path, status: "U" })}
                  onContextMenu={(e, f) => conflictMenu(e, f)}
                  actions={[
                    { label: "使用我们的", kind: "neutral", title: "git checkout --ours", run: (fs) => void resolveAll(fs, "ours") },
                    { label: "使用他们的", kind: "neutral", title: "git checkout --theirs", run: (fs) => void resolveAll(fs, "theirs") },
                    { label: "标记已解决", title: "暂存该文件", run: (fs) => stage(fs) },
                  ]}
                />
              </div>
            )}
          </div>
        )}

        <div className={`wip-section grow${collapsed.unstaged ? " collapsed" : ""}`}>
          <SectionHead open={!collapsed.unstaged} onToggle={() => toggle("unstaged")} title="Unstaged Files" count={unstaged.length}>
            {unstaged.length > 0 && (
              <button className="btn btn-sm btn-ok" disabled={!!busy} onClick={stageAll}>
                Stage all changes
              </button>
            )}
          </SectionHead>
          {!collapsed.unstaged && (
            <div className="wip-section-list">
              <FileList<FileChange>
                files={unstaged}
                isActive={activeIn("unstaged")}
                selected={selectedIn("unstaged")}
                onSelect={onSelect("unstaged")}
                onOpen={open("unstaged")}
                onContextMenu={unstagedMenu}
                actions={[{ label: "Stage File", title: "暂存", run: (fs) => stage(fs) }]}
                empty="没有未暂存的改动"
              />
            </div>
          )}
        </div>

        <div className={`wip-section grow${collapsed.staged ? " collapsed" : ""}`}>
          <SectionHead open={!collapsed.staged} onToggle={() => toggle("staged")} title="Staged Files" count={staged.length}>
            {staged.length > 0 && (
              <button className="btn btn-sm btn-danger-soft" disabled={!!busy} onClick={unstageAll}>
                Unstage all
              </button>
            )}
          </SectionHead>
          {!collapsed.staged && (
            <div className="wip-section-list">
              <FileList<FileChange>
                files={staged}
                isActive={activeIn("staged")}
                selected={selectedIn("staged")}
                onSelect={onSelect("staged")}
                onOpen={open("staged")}
                onContextMenu={stagedMenu}
                actions={[{ label: "Unstage File", kind: "danger", title: "取消暂存", run: (fs) => unstage(fs) }]}
                empty="没有已暂存的改动"
              />
            </div>
          )}
        </div>
      </div>

      <CommitBox root={root} stagedCount={stagedCount} />
    </div>
  );
}
