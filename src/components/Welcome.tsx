// New-tab page: open / clone / init a repository, recent repositories.
import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Download, FolderGit2, FolderOpen, FolderPlus, GitBranch, LoaderCircle, RotateCw, Terminal, X } from "lucide-react";
import { git, errMsg } from "../api/git";
import { useRepos } from "../store/repo";
import { useSettings } from "../store/settings";
import { installCli } from "../store/ops";
import { gitInstallHint, useSystem } from "../store/system";
import { basename } from "../lib/format";
import { isImeKey } from "../lib/keys";
import { MIN_GIT } from "../lib/version";
import { toast, trapTab } from "./ui";
import { formatKeys, openRepoDialog, pickFolder } from "./shortcuts";
import "../styles/toolbar.css";

const CLONE_PARENT_KEY = "gitdiff.cloneParent";

/** "https://github.com/a/b.git" | "git@host:a/b.git" -> "b" */
export function repoNameFromUrl(url: string): string {
  const s = url.trim().replace(/[\\/]+$/, "").replace(/\.git$/i, "");
  return s.split(/[\\/:]/).pop() ?? "";
}

/** A single directory name: no separators, no traversal, no characters invalid on Windows. */
function validFolderName(name: string): boolean {
  return name.length > 0 && name.length <= 255 && name !== "." && name !== ".." && !/[\\/:*?"<>|\u0000-\u001f]/.test(name);
}

function loadParent(): string {
  try {
    return localStorage.getItem(CLONE_PARENT_KEY) ?? "";
  } catch {
    return "";
  }
}
function saveParent(p: string) {
  try {
    localStorage.setItem(CLONE_PARENT_KEY, p);
  } catch {
    /* storage unavailable */
  }
}

/** git missing / too old (from system_info at startup). */
function GitBanner() {
  const check = useSystem((s) => s.git);
  const os = useSystem((s) => s.info?.os);
  if (!check || check.kind === "ok") return null;
  return (
    <div className={`welcome-banner ${check.kind === "missing" ? "error" : "warn"}`} role="alert">
      <AlertTriangle size={16} aria-hidden />
      <div>
        <div>{check.kind === "missing" ? "找不到 git，GitDiff 无法工作。" : `git ${check.version} 版本过旧（建议 ${MIN_GIT.join(".")} 或更新），部分功能可能失败。`}</div>
        <div className="small">{gitInstallHint(os)}</div>
      </div>
    </div>
  );
}

/** Saved tabs that could not be restored at startup (path gone, drive not mounted…). */
function MissingTabs() {
  const missing = useRepos((s) => s.missing);
  if (missing.length === 0) return null;
  return (
    <>
      <div className="welcome-section">上次未能打开</div>
      <div className="welcome-recent">
        {missing.map((p) => (
          <div key={p} className="welcome-recent-item unavailable" title={p}>
            <AlertTriangle size={16} aria-hidden />
            <div className="welcome-recent-text">
              <div className="ellipsis">{basename(p)}</div>
              <div className="faint small ellipsis">{p}</div>
            </div>
            <button className="icon-btn" title="重试打开" aria-label="重试打开" onClick={() => void useRepos.getState().openRepo(p)}>
              <RotateCw size={14} />
            </button>
            <button className="icon-btn" title="不再尝试打开" aria-label="不再尝试打开" onClick={() => useRepos.getState().forgetMissing(p)}>
              <X size={14} />
            </button>
          </div>
        ))}
      </div>
    </>
  );
}

export default function Welcome() {
  const recent = useSettings((s) => s.recent);
  const setSettings = useSettings((s) => s.set);
  const [cloning, setCloning] = useState(false);

  const initRepo = async () => {
    const dir = await pickFolder("选择要初始化为 Git 仓库的文件夹");
    if (!dir) return;
    try {
      await git.initRepo(dir);
      toast.ok(`已初始化仓库：${dir}`);
      await useRepos.getState().openRepo(dir);
    } catch (e) {
      toast.error(`初始化失败\n${errMsg(e)}`);
    }
  };

  return (
    <div className="welcome">
      <div className="welcome-card">
        <div className="welcome-brand">
          <GitBranch size={34} />
          <div>
            <div className="welcome-title">GitDiff</div>
            <div className="muted">轻量的 Git 图形客户端</div>
          </div>
        </div>
        <GitBanner />
        <div className="welcome-actions">
          <button className="welcome-action" onClick={() => void openRepoDialog()}>
            <FolderOpen size={22} />
            <span>打开仓库</span>
            <span className="faint small">{formatKeys(["mod", "O"])}</span>
          </button>
          <button className="welcome-action" onClick={() => setCloning(true)}>
            <Download size={22} />
            <span>克隆仓库</span>
            <span className="faint small">从 URL</span>
          </button>
          <button className="welcome-action" onClick={() => void initRepo()}>
            <FolderPlus size={22} />
            <span>初始化仓库</span>
            <span className="faint small">git init</span>
          </button>
        </div>
        <MissingTabs />
        <div className="welcome-section">最近打开</div>
        {recent.length === 0 ? (
          <div className="welcome-empty faint">还没有打开过仓库</div>
        ) : (
          <div className="welcome-recent">
            {recent.map((r) => (
              <div key={r} className="welcome-recent-item" title={r} onClick={() => void useRepos.getState().openRepo(r)}>
                <FolderGit2 size={16} />
                <div className="welcome-recent-text">
                  <div className="ellipsis">{basename(r)}</div>
                  <div className="faint small ellipsis">{r}</div>
                </div>
                <button
                  className="icon-btn"
                  title="从最近列表移除"
                  onClick={(e) => {
                    e.stopPropagation();
                    setSettings({ recent: recent.filter((x) => x !== r) });
                  }}
                >
                  <X size={14} />
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="welcome-hint faint small">
          命令行：在任意仓库目录运行 <code>gd .</code> 打开
          <button className="btn btn-sm welcome-cli" onClick={() => void installCli()} title="安装 gd 命令行启动器">
            <Terminal size={13} />
            安装 gd 命令行
          </button>
        </div>
      </div>
      {cloning && <CloneDialog onClose={() => setCloning(false)} />}
    </div>
  );
}

function CloneDialog({ onClose }: { onClose: () => void }) {
  const [url, setUrl] = useState("");
  const [parent, setParent] = useState(loadParent);
  const [name, setName] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const urlRef = useRef<HTMLInputElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    urlRef.current?.focus();
    return () => {
      if (prev?.isConnected) prev.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    if (!nameTouched) setName(repoNameFromUrl(url));
  }, [url, nameTouched]);

  const sep = parent.includes("\\") && !parent.includes("/") ? "\\" : "/";
  const target = parent && name ? `${parent.replace(/[\\/]+$/, "")}${sep}${name}` : "";

  const close = () => {
    if (!busy) onClose();
  };
  const browse = async () => {
    const p = await pickFolder("选择克隆到的父文件夹");
    if (p) setParent(p);
  };
  const submit = async () => {
    const u = url.trim();
    const n = name.trim();
    if (!u) return setError("请输入仓库 URL");
    if (u.length > 2048 || /\s/.test(u)) return setError("URL 格式不正确");
    if (!parent) return setError("请选择父文件夹");
    if (!validFolderName(n)) return setError("文件夹名不合法（不能包含 / \\ : * ? \" < > | 或为 . / ..）");
    setError(null);
    setBusy(true);
    try {
      const path = await git.cloneRepo(u, parent, n);
      saveParent(parent);
      toast.ok(`克隆完成：${n}`);
      onClose();
      await useRepos.getState().openRepo(path);
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="dialog-backdrop" onMouseDown={close}>
      <div
        ref={boxRef}
        className="dialog gd-modal"
        style={{ width: 540 }}
        role="dialog"
        aria-modal="true"
        aria-label="克隆仓库"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (isImeKey(e)) return; // Enter / Esc belong to the IME composition
          if (trapTab(e, boxRef.current)) return;
          if (e.key === "Escape") {
            e.stopPropagation();
            close();
          }
          // Enter on a button activates that button (Cancel / Browse), not "clone"
          if (e.key === "Enter" && !busy && !(e.target instanceof HTMLButtonElement)) {
            e.preventDefault();
            void submit();
          }
        }}
      >
        <div className="dialog-title">克隆仓库</div>
        <label className="dialog-field">
          <span>仓库 URL</span>
          <input
            ref={urlRef}
            value={url}
            disabled={busy}
            spellCheck={false}
            placeholder="https://github.com/user/repo.git 或 git@github.com:user/repo.git"
            onChange={(e) => setUrl(e.target.value)}
          />
        </label>
        <div className="dialog-field">
          <span>克隆到</span>
          <div className="gd-path-row">
            <input value={parent} readOnly placeholder="选择父文件夹…" onClick={() => !busy && void browse()} />
            <button className="btn" disabled={busy} onClick={() => void browse()}>
              <FolderOpen size={14} />
              选择…
            </button>
          </div>
        </div>
        <label className="dialog-field">
          <span>文件夹名</span>
          <input
            value={name}
            disabled={busy}
            spellCheck={false}
            onChange={(e) => {
              setName(e.target.value);
              setNameTouched(true);
            }}
          />
        </label>
        {target && <div className="faint small ellipsis" title={target}>将克隆到：{target}</div>}
        {error && <div className="dialog-error gd-pre">{error}</div>}
        <div className="dialog-buttons">
          <button className="btn" disabled={busy} onClick={close}>取消</button>
          <button className="btn btn-primary" disabled={busy} onClick={() => void submit()}>
            {busy && <LoaderCircle size={14} className="spin" />}
            {busy ? "正在克隆…" : "克隆"}
          </button>
        </div>
      </div>
    </div>
  );
}
