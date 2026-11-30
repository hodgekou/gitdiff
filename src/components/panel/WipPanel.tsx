// Working-directory panel: unstaged / staged / conflicted files + commit box.
import { useMemo, useState, type MouseEvent, type ReactNode } from "react";
import { ChevronDown, ChevronRight, Trash2, Plus, Minus, Undo2, Check, AlertTriangle } from "lucide-react";
import { git, type FileChange } from "../../api/git";
import { useRepos, type DiffTarget } from "../../store/repo";
import * as ops from "../../store/ops";
import { conflictRegions } from "../../lib/diff";
import { planConflictResolution, shouldConfirmResolution } from "../../lib/conflictPlan";
import { opAbortLabel, opCanContinue, opCanSkip, opLabel } from "../../lib/operation";
import { shortSha } from "../../lib/format";
import { withOldPaths } from "../../lib/paths";
import { confirmDialog, showMenu, type MenuItem } from "../ui";
import { conflictSides, describeConflict } from "../diff/ConflictView";
import { splitLines } from "../diff/FileView";
import FileList, { PathTreeToggle, type FileRow } from "./FileList";
import CommitBox from "./CommitBox";
import { fileItems, ignoreMenu } from "./fileMenu";
import { useT } from "../../i18n";
import { m } from "../../i18n/locales/panel";
import { m as dm } from "../../i18n/locales/diff";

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
      {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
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
  const t = useT(m);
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

  useT(dm); // subscribe to locale changes for conflictSides / describeConflict
  const op = state?.operation ?? null;
  const sides = conflictSides(op);

  // Renames / copies: both sides, or half of the rename stays staged (old path as a deletion).
  const stage = (fs: FileRow[]) => {
    if (fs.length) void ops.stageFiles(root, withOldPaths(fs));
  };
  const unstage = (fs: FileRow[]) => {
    if (fs.length) void ops.unstageFiles(root, withOldPaths(fs));
  };
  const discard = (fs: FileChange[]) => ops.discardFiles(root, fs);
  // Confirm before deleting files (`git rm`) or batch-overwriting multiple conflicts.
  const resolveAll = async (fs: ConflictRow[], side: "ours" | "theirs") => {
    if (!fs.length) return;
    const plan = planConflictResolution(fs, side);
    if (shouldConfirmResolution(plan)) {
      const sideName = side === "ours" ? sides.ours : sides.theirs;
      const msg =
        plan.items.length === 1 && plan.deletePaths.length === 1
          ? t("resolveConfirmDeleteOne", { side: sideName, path: plan.deletePaths[0] })
          : t("resolveConfirmBatch", {
              side: sideName,
              overwrite: plan.overwritePaths.length,
              del: plan.deletePaths.length,
            });
      const ok = await confirmDialog({
        title: t("resolveConfirmTitle"),
        message: msg,
        okText: sideName,
        danger: plan.deletePaths.length > 0,
      });
      if (!ok) return;
    }
    for (const item of plan.items) {
      if (!(await ops.resolveWith(root, item.path, item.side))) break;
    }
  };
  const markResolvedAll = async (fs: ConflictRow[]) => {
    if (!fs.length) return;
    let withMarkers = 0;
    let firstMarkerPath = "";
    let firstUncheckedPath = "";
    for (const f of fs) {
      if (f.xy === "DD") continue;
      try {
        const left = conflictRegions(splitLines(await git.fileContent(root, null, f.path))).starts.length;
        if (left > 0) {
          withMarkers++;
          if (!firstMarkerPath) firstMarkerPath = f.path;
        }
      } catch {
        if (!/D/.test(f.xy) && !firstUncheckedPath) firstUncheckedPath = f.path;
      }
    }
    if (withMarkers > 0) {
      const ok = await confirmDialog({
        title: t("markResolved"),
        message: t("markResolvedMarkersBatch", { n: withMarkers, path: firstMarkerPath }),
        okText: t("markResolved"),
      });
      if (!ok) return;
    } else if (firstUncheckedPath) {
      const ok = await confirmDialog({
        title: t("markResolved"),
        message: t("markResolvedUnchecked", { path: firstUncheckedPath }),
        okText: t("markResolved"),
      });
      if (!ok) return;
    }
    void ops.stageFiles(root, fs.map((f) => f.path));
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

  const many = (fs: FileRow[], label: string) => (fs.length > 1 ? t("manyFiles", { label, n: fs.length }) : label);

  const unstagedMenu = (e: MouseEvent, f: FileChange, targets: FileChange[]) => {
    const items: MenuItem[] = [
      { label: many(targets, t("stage")), icon: <Plus size={16} />, onClick: () => stage(targets) },
      { label: many(targets, t("discardChanges")), icon: <Undo2 size={16} />, danger: true, onClick: () => discard(targets) },
      "sep",
      { label: t("viewDiff"), onClick: () => open("unstaged")(f) },
    ];
    if (targets.length === 1) items.push(ignoreMenu(root, f.path));
    items.push("sep", ...fileItems(root, f.path, { existsOnDisk: f.status !== "D" }));
    showMenu(e, items);
  };

  const stagedMenu = (e: MouseEvent, f: FileChange, targets: FileChange[]) => {
    const items: MenuItem[] = [
      { label: many(targets, t("unstage")), icon: <Minus size={16} />, onClick: () => unstage(targets) },
      "sep",
      { label: t("viewDiff"), onClick: () => open("staged")(f) },
      "sep",
      ...fileItems(root, f.path, { existsOnDisk: f.status !== "D" }),
    ];
    showMenu(e, items);
  };

  const conflictMenu = (e: MouseEvent, f: ConflictRow) => {
    const desc = describeConflict(f.xy, sides);
    const items: MenuItem[] = [
      ...desc.actions.map((a) => ({
        label: a.label,
        onClick: () => void resolveAll([f], a.side),
      })),
      { label: t("markResolvedStage"), icon: <Check size={16} />, onClick: () => void markResolvedAll([f]) },
      "sep",
      { label: t("viewDiff"), onClick: () => openDiff(root, { source: "unstaged", path: f.path, status: "U" }) },
      "sep",
      ...fileItems(root, f.path, { existsOnDisk: !/D/.test(f.xy) }),
    ];
    showMenu(e, items);
  };

  const branch = state?.head.branch;
  const headSha = state?.head.sha;
  // Unborn HEAD (sha null): discard-all is `git stash push`, which needs a commit.
  const unborn = !!state && !headSha;
  // "{n} file changes on <branch chip>": the chip sits where the {branch} marker is in the translation.
  const [headerBefore, headerAfter = ""] = t(total === 1 ? "wipHeaderOne" : "wipHeaderMany", { n: total }).split("{branch}");

  return (
    <div className="rp">
      <div className="rp-header">
        <button
          className="icon-btn"
          title={unborn ? t("discardAllUnborn") : t("discardAll")}
          style={{ color: total > 0 && !unborn ? "var(--danger)" : undefined }}
          disabled={total === 0 || !!busy || unborn}
          onClick={() => ops.discardAll(root)}
        >
          <Trash2 size={18} />
        </button>
        <div className="rp-header-title">
          {headerBefore}
          {branch ? (
            <span className="rp-branch-chip" title={branch}>
              {branch}
            </span>
          ) : (
            <span className="rp-branch-chip" title={t("detachedHead")}>
              HEAD{headSha ? ` (${shortSha(headSha)})` : ""}
            </span>
          )}
          {headerAfter}
        </div>
        <span style={{ width: 26 }} />
      </div>

      {op && (
        <div className="rp-notice">
          <AlertTriangle size={16} style={{ color: "var(--warn)" }} />
          <span className="rp-notice-text">
            {t("opInProgress", { op: opLabel(op) })}
            {op === "bisect"
              ? ""
              : conflicts.length > 0
                ? t(conflicts.length === 1 ? "opConflictsLeftOne" : "opConflictsLeftMany", { n: conflicts.length })
                : t("opConflictsResolved")}
          </span>
          {opCanContinue(op) && (
            <button className="btn btn-sm btn-primary" disabled={!!busy || conflicts.length > 0} onClick={() => ops.continueOp(root)} title={conflicts.length > 0 ? t("resolveConflictsFirst") : undefined}>
              {t("continue")}
            </button>
          )}
          {opCanSkip(op) && (
            <button className="btn btn-sm" disabled={!!busy} onClick={() => ops.skipOp(root)}>
              {t("skip")}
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
        {status === null && <div className="rp-loading">{t("loading")}</div>}

        {conflicts.length > 0 && (
          <div className={`wip-section conflicts${collapsed.conflicted ? " collapsed" : ""}`}>
            <SectionHead open={!collapsed.conflicted} onToggle={() => toggle("conflicted")} title={t("conflictedFiles")} count={conflicts.length} className="wip-conflict-title" />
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
                    { label: sides.ours, kind: "neutral", title: dm.t("useSideTip", { flag: "ours", side: sides.ours }), run: (fs) => void resolveAll(fs, "ours") },
                    { label: sides.theirs, kind: "neutral", title: dm.t("useSideTip", { flag: "theirs", side: sides.theirs }), run: (fs) => void resolveAll(fs, "theirs") },
                    { label: t("markResolved"), title: t("stageThisFile"), run: (fs) => void markResolvedAll(fs) },
                  ]}
                />
              </div>
            )}
          </div>
        )}

        <div className={`wip-section grow${collapsed.unstaged ? " collapsed" : ""}`}>
          <SectionHead open={!collapsed.unstaged} onToggle={() => toggle("unstaged")} title={t("unstagedFiles")} count={unstaged.length}>
            {unstaged.length > 0 && (
              <button className="btn btn-sm btn-ok" disabled={!!busy} onClick={stageAll}>
                {t("stageAllChanges")}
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
                actions={[{ label: t("stageFile"), title: t("stage"), run: (fs) => stage(fs) }]}
                empty={t("noUnstaged")}
              />
            </div>
          )}
        </div>

        <div className={`wip-section grow${collapsed.staged ? " collapsed" : ""}`}>
          <SectionHead open={!collapsed.staged} onToggle={() => toggle("staged")} title={t("stagedFiles")} count={staged.length}>
            {staged.length > 0 && (
              <button className="btn btn-sm btn-danger-soft" disabled={!!busy} onClick={unstageAll}>
                {t("unstageAll")}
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
                actions={[{ label: t("unstageFile"), kind: "danger", title: t("unstage"), run: (fs) => unstage(fs) }]}
                empty={t("noStaged")}
              />
            </div>
          )}
        </div>
      </div>

      <CommitBox root={root} stagedCount={stagedCount} />
    </div>
  );
}
