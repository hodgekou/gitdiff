// Repository toolbar: repo/branch pickers, main actions, commit search, in-progress operation banner.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  ArrowDownToLine,
  ArrowUpFromLine,
  Check,
  ChevronDown,
  ChevronRight,
  CloudDownload,
  FolderOpen,
  GitBranch,
  GitBranchPlus,
  LoaderCircle,
  Redo2,
  Search,
  Link2Off,
  Settings2,
  ShieldAlert,
  SquareTerminal,
  Undo2,
  UserCheck,
  UserRound,
  UserX,
  Wrench,
  X,
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { git, errMsg, type RefInfo } from "../api/git";
import { useRepos } from "../store/repo";
import { useSettings, type PullMode } from "../store/settings";
import * as ops from "../store/ops";
import { basename, shortSha } from "../lib/format";
import { showMenu, toast, type MenuItem } from "./ui";
import { FOCUS_SEARCH_EVENT, formatKeys, isMac, openRepoDialog } from "./shortcuts";
import { buildItems, itemMatches, selectionKey, type GraphItem } from "./graph/model";
import { isImeKey } from "../lib/keys";
import { opAbortLabel, opCanContinue, opCanSkip, opLabel } from "../lib/operation";
import { shortEditorName } from "../lib/editorChoice";
import { openInEditor, useChosenEditor } from "../store/editors";
import { editorIcon, editorMenuItems } from "./editorMenu";
import { accounts } from "../api/accounts";
import { badgeState, sameLogin, shouldSuggest } from "../lib/accountsView";
import { ensureAccounts, openBindDialog, useAccounts } from "../store/accounts";
import { openSettingsAt } from "./shortcuts";
import "../styles/toolbar.css";

const PULL_LABELS: Record<PullMode, string> = {
  "ff-only": "Pull (fast-forward only)",
  merge: "Pull (merge)",
  rebase: "Pull (rebase)",
};

/** Open a menu right below an element. */
function menuBelow(el: HTMLElement, items: MenuItem[]) {
  const r = el.getBoundingClientRect();
  showMenu({ clientX: r.left, clientY: r.bottom + 2 }, items);
}

// Every part subscribes to just the slice of the repo it shows (narrow zustand selectors): a selection
// change or a status refresh must not re-render the whole toolbar.
export default function Toolbar() {
  const root = useRepos((s) => (s.active && s.repos[s.active] ? s.active : null));
  const hasOp = useRepos((s) => !!(s.active && s.repos[s.active]?.state?.operation));
  if (!root) return null;
  return (
    <>
      <div className="toolbar">
        <div className="tb-left">
          <RepoPicker root={root} />
          <ChevronRight size={18} className="tb-chevron" />
          <BranchPicker key={root} root={root} />
        </div>
        <div className="tb-center">
          <Actions root={root} />
        </div>
        <div className="tb-right">
          <BusyIndicator root={root} />
          <AccountBadge root={root} />
          <SearchBox key={root} root={root} />
        </div>
      </div>
      {hasOp && <OpBanner root={root} />}
      <AccountSuggestBanner key={root} root={root} />
    </>
  );
}

/** Running op label + spinner; network ops (fetch / pull / push …) can be cancelled from here. */
function BusyIndicator({ root }: { root: string }) {
  const { busy, loading, cancelable } = useRepos(
    useShallow((s) => {
      const r = s.repos[root];
      return { busy: r?.busy ?? null, loading: !!r?.loading, cancelable: !!r?.cancelable };
    }),
  );
  if (!busy && !loading) return null;
  const text = busy ?? "加载中";
  return (
    <span className="tb-busy" title={text} role="status">
      <LoaderCircle size={16} className="spin" aria-hidden />
      <span className="ellipsis">{text}…</span>
      {busy && cancelable && (
        <button className="tb-cancel" title="终止正在运行的网络操作" onClick={() => void ops.cancelNetwork(root)}>
          取消
        </button>
      )}
    </span>
  );
}

// ---------------------------------------------------------------- pickers
function RepoPicker({ root }: { root: string }) {
  const recent = useSettings((s) => s.recent);
  const name = useRepos((s) => s.repos[root]?.info.name ?? "");
  const openMenu = (el: HTMLElement) => {
    const items: MenuItem[] = recent.map((r) => ({
      label: basename(r),
      hint: r.length > 42 ? "…" + r.slice(-40) : r,
      icon: r === root ? <Check size={16} /> : undefined,
      onClick: () => void useRepos.getState().openRepo(r),
    }));
    if (items.length) items.push("sep");
    items.push(
      { label: "打开仓库…", hint: formatKeys(["mod", "O"]), icon: <FolderOpen size={16} />, onClick: () => void openRepoDialog() },
      {
        label: isMac ? "在 Finder 中显示" : "在资源管理器中显示",
        onClick: () => git.revealFile(root, "").catch((e) => toast.error(errMsg(e))),
      },
    );
    menuBelow(el, items);
  };
  return (
    <button className="tb-picker" title={root} onClick={(e) => openMenu(e.currentTarget)}>
      <span className="tb-label">repository</span>
      <span className="tb-value">
        <span className="ellipsis">{name || basename(root)}</span>
        <ChevronDown size={15} />
      </span>
    </button>
  );
}

function BranchPicker({ root }: { root: string }) {
  const state = useRepos((s) => s.repos[root]?.state ?? null);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [hi, setHi] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const head = state?.head;
  const label = head?.detached || !head?.branch ? (head?.sha ? shortSha(head.sha) : "—") : head.branch;

  const locals = useMemo(() => {
    const all = (state?.refs ?? []).filter((r) => r.kind === "local");
    const needle = q.trim().toLowerCase();
    const list = needle ? all.filter((r) => r.name.toLowerCase().includes(needle)) : all;
    return [...list].sort((a, b) => Number(b.isHead) - Number(a.isHead) || a.name.localeCompare(b.name));
  }, [state, q]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.setTimeout(() => input.current?.focus(), 0);
    return () => window.removeEventListener("mousedown", onDown);
  }, [open]);
  useEffect(() => setHi(0), [q, open]);

  const choose = (ref: RefInfo) => {
    setOpen(false);
    setQ("");
    if (!ref.isHead) void ops.checkout(root, { ref });
  };

  return (
    <div className="tb-picker-wrap" ref={box}>
      <button className={`tb-picker${open ? " open" : ""}`} onClick={() => setOpen(!open)} title={head?.detached ? "detached HEAD" : label}>
        <span className="tb-label">branch</span>
        <span className="tb-value">
          <span className="ellipsis">{label}</span>
          {head?.detached && <span className="tb-detached">detached</span>}
          <ChevronDown size={15} />
        </span>
      </button>
      {open && (
        <div
          className="tb-pop"
          onKeyDown={(e) => {
            if (e.key === "Escape" && !isImeKey(e)) setOpen(false);
          }}
        >
          <input
            ref={input}
            className="input"
            placeholder="查找本地分支…"
            value={q}
            spellCheck={false}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (isImeKey(e)) return; // Enter / arrows belong to the IME composition
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setHi(Math.min(hi + 1, locals.length - 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setHi(Math.max(hi - 1, 0));
              } else if (e.key === "Enter" && locals[hi]) {
                e.preventDefault();
                choose(locals[hi]);
              }
            }}
          />
          <div className="tb-pop-list">
            {locals.length === 0 && <div className="tb-pop-empty">没有匹配的分支</div>}
            {locals.map((r, i) => (
              <div
                key={r.full}
                className={`tb-pop-item${i === hi ? " hi" : ""}${r.isHead ? " head" : ""}`}
                onMouseEnter={() => setHi(i)}
                onClick={() => choose(r)}
              >
                {r.isHead ? <Check size={15} /> : <GitBranch size={15} />}
                <span className="ellipsis">{r.name}</span>
                {(r.ahead > 0 || r.behind > 0) && (
                  <span className="tb-ab">
                    {r.ahead > 0 && `${r.ahead}↑`}
                    {r.ahead > 0 && r.behind > 0 && " "}
                    {r.behind > 0 && `${r.behind}↓`}
                  </span>
                )}
              </div>
            ))}
          </div>
          <div
            className="tb-pop-item tb-pop-foot"
            onClick={() => {
              setOpen(false);
              void ops.createBranch(root);
            }}
          >
            <GitBranchPlus size={15} />
            <span>新建分支…</span>
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- actions
function TbButton({
  icon, label, title, disabled, onClick, onContextMenu, active, compact,
}: {
  icon: ReactNode; label: string; title?: string; disabled?: boolean; active?: boolean;
  /** icon only (the label stays as the accessible name) */
  compact?: boolean;
  onClick: () => void; onContextMenu?: (e: React.MouseEvent) => void;
}) {
  return (
    <button
      className={`tb-btn${active ? " active" : ""}${compact ? " tb-btn-compact" : ""}`}
      title={title ?? label}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      onContextMenu={onContextMenu}
    >
      {icon}
      <span className="tb-btn-label">{label}</span>
    </button>
  );
}

function Actions({ root }: { root: string }) {
  const pullMode = useSettings((s) => s.pullMode);
  const setSettings = useSettings((s) => s.set);
  const a = useRepos(
    useShallow((s) => {
      const r = s.repos[root];
      const ws = r?.status;
      const st = r?.state;
      const cur = st?.refs.find((x) => x.kind === "local" && x.isHead);
      return {
        undoLabel: r?.undo[r.undo.length - 1]?.label ?? null,
        redoLabel: r?.redo[r.redo.length - 1]?.label ?? null,
        busy: !!r?.busy,
        hasRemote: (st?.remotes.length ?? 0) > 0,
        stashes: st?.stashes.length ?? 0,
        stash0: st?.stashes[0]?.message ?? "",
        dirty: !ws || ws.staged.length + ws.unstaged.length + ws.conflicted.length > 0,
        headBranch: st?.head.branch ?? null,
        curName: cur?.name ?? null,
        curAhead: cur?.ahead ?? 0,
        terminalOpen: !!r?.terminalOpen,
      };
    }),
  );
  const { busy, hasRemote, stashes, dirty } = a;

  const pullMenu = (el: HTMLElement) =>
    menuBelow(el, [
      { label: "Fetch All", icon: <CloudDownload size={16} />, onClick: () => void ops.fetchAll(root) },
      "sep",
      ...(Object.keys(PULL_LABELS) as PullMode[]).map((m) => ({
        label: PULL_LABELS[m],
        hint: m === pullMode ? "默认" : undefined,
        onClick: () => void ops.pull(root, m),
      })),
      "sep",
      {
        label: "设为默认",
        submenu: (Object.keys(PULL_LABELS) as PullMode[]).map((m) => ({
          label: PULL_LABELS[m],
          icon: m === pullMode ? <Check size={16} /> : undefined,
          onClick: () => setSettings({ pullMode: m }),
        })),
      },
    ]);
  const pushMenu = (e: { clientX: number; clientY: number; preventDefault?: () => void }) =>
    showMenu(e, [
      { label: "Push", onClick: () => void ops.push(root) },
      { label: "Force push (--force-with-lease)", danger: true, onClick: () => void ops.push(root, undefined, true) },
    ]);

  const pullTitle = `${PULL_LABELS[pullMode]} (${formatKeys(["mod", "shift", "P"])})`;
  const pushTitle = a.curName
    ? `Push ${a.curName}${a.curAhead ? `（领先 ${a.curAhead}）` : ""} (${formatKeys(["mod", "shift", "K"])})\n右键：Force push`
    : "Push";

  return (
    <>
      <TbButton
        icon={<Undo2 size={18} />}
        label="Undo"
        compact
        title={a.undoLabel ? `撤销：${a.undoLabel} (${formatKeys(["mod", "Z"])})` : "没有可撤销的操作"}
        disabled={!a.undoLabel || busy}
        onClick={() => void ops.undo(root)}
      />
      <TbButton
        icon={<Redo2 size={18} />}
        label="Redo"
        compact
        title={a.redoLabel ? `重做：${a.redoLabel} (${formatKeys(isMac ? ["mod", "shift", "Z"] : ["mod", "Y"])})` : "没有可重做的操作"}
        disabled={!a.redoLabel || busy}
        onClick={() => void ops.redo(root)}
      />
      <span className="tb-gap" />
      <div className="tb-split">
        <TbButton
          icon={<ArrowDownToLine size={18} />}
          label="Pull"
          title={pullTitle}
          disabled={!hasRemote || busy}
          onClick={() => void ops.pull(root)}
          onContextMenu={(e) => {
            e.preventDefault();
            pullMenu(e.currentTarget as HTMLElement);
          }}
        />
        <button className="tb-caret" title="Pull 选项" disabled={!hasRemote || busy} onClick={(e) => pullMenu(e.currentTarget)}>
          <ChevronDown size={14} />
        </button>
      </div>
      <div className="tb-split">
        <TbButton
          icon={<ArrowUpFromLine size={18} />}
          label="Push"
          title={pushTitle}
          disabled={!hasRemote || busy || !a.headBranch}
          onClick={() => void ops.push(root)}
          onContextMenu={(e) => pushMenu(e)}
        />
        <button
          className="tb-caret"
          title="Push 选项"
          disabled={!hasRemote || busy || !a.headBranch}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            pushMenu({ clientX: r.left, clientY: r.bottom + 2 });
          }}
        >
          <ChevronDown size={14} />
        </button>
      </div>
      <TbButton
        icon={<GitBranchPlus size={18} />}
        label="Branch"
        title={`新建分支 (${formatKeys(["mod", "shift", "B"])})`}
        disabled={busy}
        onClick={() => void ops.createBranch(root)}
      />
      <TbButton
        icon={<Archive size={18} />}
        label="Stash"
        title={`Stash 当前改动 (${formatKeys(["mod", "shift", "S"])})\n右键：带说明的 Stash`}
        disabled={busy || !dirty}
        onClick={() => void ops.stash(root)}
        onContextMenu={(e) =>
          showMenu(e, [
            { label: "Stash", onClick: () => void ops.stash(root) },
            { label: "Stash（填写说明）…", onClick: () => void ops.stash(root, true) },
          ])
        }
      />
      <TbButton
        icon={<ArchiveRestore size={18} />}
        label="Pop"
        title={stashes ? `Pop stash@{0}：${a.stash0}` : "没有 stash"}
        disabled={busy || stashes === 0}
        onClick={() => void ops.stashPop(root)}
      />
      <span className="tb-divider" />
      <EditorButton root={root} />
      <TbButton
        icon={<SquareTerminal size={18} />}
        label="Terminal"
        compact
        title={`终端 (${formatKeys(["ctrl", "`"])})`}
        active={a.terminalOpen}
        onClick={() => useRepos.getState().toggleTerminal(root)}
      />
    </>
  );
}

/** Split button: open the repo in its editor / IDE; ▾ lists every detected + custom editor. */
function EditorButton({ root }: { root: string }) {
  const { choice, ready } = useChosenEditor(root);
  const editor = choice?.editor ?? null;
  const keys = formatKeys(["mod", "shift", "O"]);
  const title = editor
    ? `在 ${editor.name} 中打开 (${keys})${choice?.source === "recommended" ? "\n根据项目类型推荐" : ""}\n右键 / ▾：选择其他编辑器`
    : ready
      ? "没有检测到编辑器 / IDE（▾ 可设置自定义编辑器）"
      : "正在检测编辑器…";
  const menu = (el: HTMLElement) => menuBelow(el, editorMenuItems(root));
  return (
    <div className="tb-split">
      <button
        className="tb-btn tb-editor"
        title={title}
        aria-label={editor ? `在 ${editor.name} 中打开` : "在 IDE 中打开"}
        disabled={!editor}
        onClick={() => void openInEditor(root)}
        onContextMenu={(e) => {
          e.preventDefault();
          menu(e.currentTarget);
        }}
      >
        <span className="tb-btn-label ellipsis">{editor ? shortEditorName(editor) : "IDE"}</span>
        {editorIcon(18)}
      </button>
      <button className="tb-caret" title="选择编辑器 / IDE" aria-label="选择编辑器 / IDE" aria-haspopup="menu" onClick={(e) => menu(e.currentTarget)}>
        <ChevronDown size={14} />
      </button>
    </div>
  );
}

// ---------------------------------------------------------------- search
/** Whether the search box is expanded, per repo (the query itself lives in the repo store). */
const searchOpen = new Map<string, boolean>();
const EMPTY_STASHES: never[] = [];
const EMPTY_COMMITS: never[] = [];

/** Graph row the "next/prev match" buttons can select (WIP never matches). */
function itemSelection(it: GraphItem) {
  return it.kind === "stash"
    ? ({ kind: "stash", sha: it.stash.sha, index: it.stash.index } as const)
    : ({ kind: "commit", sha: it.key } as const);
}

function SearchBox({ root }: { root: string }) {
  const search = useRepos((s) => s.repos[root]?.search ?? "");
  const [open, setOpenState] = useState(() => searchOpen.get(root) ?? false);
  const setOpen = (v: boolean) => {
    if (v) searchOpen.set(root, true);
    else searchOpen.delete(root);
    setOpenState(v);
  };
  const input = useRef<HTMLInputElement>(null);
  const setSearch = useRepos((s) => s.setSearch);
  const shown = open || search !== "";

  // Focus after the commit that mounts the input: a timeout raced the render (the custom event gets
  // default priority, so React could render after the timeout fired and ⌘F left the box unfocused).
  const [focusTick, setFocusTick] = useState(0);
  useEffect(() => {
    if (focusTick === 0) return;
    input.current?.focus();
    input.current?.select();
  }, [focusTick]);
  useEffect(() => {
    const onFocus = () => {
      searchOpen.set(root, true);
      setOpenState(true);
      setFocusTick((t) => t + 1);
    };
    window.addEventListener(FOCUS_SEARCH_EVENT, onFocus);
    return () => window.removeEventListener(FOCUS_SEARCH_EVENT, onFocus);
  }, [root]);

  // Same rows, order and matching rule as the graph's dimming (graph/model.ts: itemMatches),
  // so "n / m" and Enter / Shift+Enter walk exactly the highlighted rows, stashes included.
  const q = search.trim().toLowerCase();
  return (
    <SearchField
      root={root}
      q={q}
      search={search}
      shown={shown}
      input={input}
      onOpen={() => {
        setOpen(true);
        setFocusTick((t) => t + 1);
      }}
      onClear={() => {
        setSearch(root, "");
        setOpen(false);
        input.current?.blur();
      }}
      onBlurEmpty={() => setOpen(false)}
    />
  );
}

/** The search input + match counter. Commits / selection are only read while a query is typed. */
function SearchField({
  root, q, search, shown, input, onOpen, onClear, onBlurEmpty,
}: {
  root: string; q: string; search: string; shown: boolean; input: React.RefObject<HTMLInputElement | null>;
  onOpen: () => void; onClear: () => void; onBlurEmpty: () => void;
}) {
  const setSearch = useRepos((s) => s.setSearch);
  const { commits, stashes, selection } = useRepos(
    useShallow((s) => {
      const r = s.repos[root];
      // no query: don't subscribe to commits / selection at all (no re-render on every click in the graph)
      if (!q || !r) return { commits: EMPTY_COMMITS, stashes: EMPTY_STASHES, selection: null };
      return { commits: r.commits, stashes: r.state?.stashes ?? EMPTY_STASHES, selection: r.selection };
    }),
  );
  const matches = useMemo(() => {
    if (!q) return [] as GraphItem[];
    return buildItems(commits, stashes, false, null).filter((it) => itemMatches(it, q));
  }, [q, commits, stashes]);
  const selKey = selectionKey(selection);
  const cur = selKey ? matches.findIndex((it) => it.key === selKey) : -1;

  const go = (dir: 1 | -1) => {
    if (matches.length === 0) return;
    const next = cur < 0 ? (dir > 0 ? 0 : matches.length - 1) : (cur + dir + matches.length) % matches.length;
    useRepos.getState().select(root, itemSelection(matches[next]), true);
  };
  const clear = onClear;

  if (!shown) {
    return (
      <button className="tb-icon" title={`搜索提交 (${formatKeys(["mod", "F"])})`} onClick={onOpen}>
        <Search size={18} />
      </button>
    );
  }
  return (
    <div className="tb-search">
      <Search size={16} />
      <input
        ref={input}
        value={search}
        placeholder="搜索提交信息 / 作者 / SHA"
        aria-label="搜索提交"
        spellCheck={false}
        maxLength={200}
        onChange={(e) => setSearch(root, e.target.value)}
        onBlur={() => search === "" && onBlurEmpty()}
        onKeyDown={(e) => {
          if (isImeKey(e)) return;
          if (e.key === "Enter") {
            e.preventDefault();
            go(e.shiftKey ? -1 : 1);
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            clear();
          }
        }}
      />
      {q && <span className={`tb-search-count${matches.length === 0 ? " none" : ""}`}>{cur >= 0 ? cur + 1 : 0}/{matches.length}</span>}
      <button className="tb-search-x" title="清空 (Esc)" onMouseDown={(e) => e.preventDefault()} onClick={clear}>
        <X size={15} />
      </button>
    </div>
  );
}

// ---------------------------------------------------------------- operation banner
function OpBanner({ root }: { root: string }) {
  const { op, conflicts, busy } = useRepos(
    useShallow((s) => {
      const r = s.repos[root];
      return { op: r?.state?.operation ?? null, conflicts: r?.status?.conflicted.length ?? 0, busy: !!r?.busy };
    }),
  );
  if (!op) return null;
  return (
    <div className={`op-banner op-${op}`} role="status">
      <AlertTriangle size={17} aria-hidden />
      <span>
        正在进行 <b>{opLabel(op)}</b>
        {op === "bisect" ? " — 在终端里用 git bisect good / bad 标记提交" : " — 解决冲突后继续"}
        {conflicts > 0 && <span className="op-conflicts">（{conflicts} 个文件有冲突）</span>}
      </span>
      <span className="spacer" />
      {opCanContinue(op) && (
        <button className="btn btn-sm btn-ok" disabled={busy || conflicts > 0} title={conflicts > 0 ? "请先解决所有冲突" : undefined} onClick={() => void ops.continueOp(root)}>
          继续
        </button>
      )}
      {opCanSkip(op) && (
        <button className="btn btn-sm" disabled={busy} onClick={() => void ops.skipOp(root)}>
          跳过
        </button>
      )}
      <button className="btn btn-sm btn-danger-soft" disabled={busy} onClick={() => void ops.abortOp(root)}>
        {opAbortLabel(op)}
      </button>
    </div>
  );
}

// ---------------------------------------------------------------- GitHub account binding
/** Bound GitHub account of the repo (or "未绑定账号"); red when the commit identity doesn't match it. */
function AccountBadge({ root }: { root: string }) {
  const binding = useRepos((s) => s.repos[root]?.binding);
  const busy = useRepos((s) => !!s.repos[root]?.busy);
  const badge = badgeState(binding);
  if (badge.kind === "hidden") return null;

  const openMenu = (el: HTMLElement) => {
    const report = ensureAccounts();
    const { loading, error } = useAccounts.getState();
    const accountItems: MenuItem[] = report?.accounts.length
      ? report.accounts.map((a) => ({
          label: `@${a.login}`,
          hint: a.aliases[0],
          icon: sameLogin(binding?.login, a.login) ? <Check size={16} /> : undefined,
          onClick: () => openBindDialog(root, a.login),
        }))
      : [{ label: loading || !report ? (error ? "检测失败" : "正在检测账号…") : "未检测到 GitHub 账号", disabled: true }];
    const items: MenuItem[] = [];
    if (binding) {
      items.push({ label: `已绑定 @${binding.login}`, hint: binding.alias, icon: <UserCheck size={16} />, disabled: true });
      if (!binding.ok) items.push({ label: "修正身份", icon: <Wrench size={16} />, disabled: busy, onClick: () => void ops.fixIdentity(root) });
      items.push("sep");
    }
    items.push({ label: binding ? "改绑到账号" : "绑定到账号", icon: <UserRound size={16} />, submenu: accountItems });
    if (binding) items.push({ label: "解除绑定", icon: <Link2Off size={16} />, danger: true, disabled: busy, onClick: () => void ops.unbindAccount(root) });
    items.push("sep", { label: "管理账号…", icon: <Settings2 size={16} />, onClick: () => openSettingsAt("accounts") });
    menuBelow(el, items);
  };

  const Icon = badge.kind === "bad" ? ShieldAlert : badge.kind === "ok" ? UserCheck : UserX;
  return (
    <button
      className={`tb-account tb-account-${badge.kind}`}
      title={badge.title}
      aria-label={`GitHub 账号：${badge.label}${badge.kind === "bad" ? "（身份不一致）" : ""}`}
      aria-haspopup="menu"
      onClick={(e) => openMenu(e.currentTarget)}
    >
      <Icon size={16} aria-hidden />
      <span className="ellipsis">{badge.label}</span>
      <ChevronDown size={14} aria-hidden />
    </button>
  );
}

/**
 * Unbound repo whose github.com remote owner matches a detected account: offer to bind it (non-blocking).
 * "忽略" is remembered per repo (settings.accountSuggestDismissed).
 */
function AccountSuggestBanner({ root }: { root: string }) {
  const binding = useRepos((s) => s.repos[root]?.binding);
  const dismissed = useSettings((s) => s.accountSuggestDismissed);
  // the backend's suggestion reads the cached accounts report: ask again once it is (re)loaded
  const report = useAccounts((s) => s.report);
  const [login, setLogin] = useState<string | null>(null);
  const unbound = binding === null;
  const isDismissed = dismissed.includes(root);

  useEffect(() => {
    if (!unbound || isDismissed) return;
    let live = true;
    accounts
      .suggest(root)
      .then((l) => live && setLogin(l))
      .catch(() => live && setLogin(null));
    return () => {
      live = false;
    };
  }, [root, unbound, isDismissed, report]);

  if (!shouldSuggest(binding, login, root, dismissed) || !login) return null;
  return (
    <div className="op-banner acc-banner" role="status">
      <UserRound size={17} aria-hidden />
      <span>
        此仓库属于 <b>@{login}</b>，绑定到该账号提交？
        <span className="faint small"> 绑定后会校验提交邮箱，避免用错身份</span>
      </span>
      <span className="spacer" />
      <button className="btn btn-sm btn-primary" onClick={() => openBindDialog(root, login)}>
        绑定
      </button>
      <button
        className="btn btn-sm"
        onClick={() => {
          const s = useSettings.getState();
          if (!s.accountSuggestDismissed.includes(root)) s.set({ accountSuggestDismissed: [...s.accountSuggestDismissed, root] });
        }}
      >
        忽略
      </button>
    </div>
  );
}
