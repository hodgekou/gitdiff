// New-tab page: open / clone / init a repository, recent repositories.
import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Download, FolderGit2, FolderOpen, FolderPlus, GitBranch, LoaderCircle, RotateCw, Terminal, X } from "lucide-react";
import { git, errMsg } from "../api/git";
import { useRepos } from "../store/repo";
import { useSettings } from "../store/settings";
import { installCli, trackGlobalGitOp } from "../store/ops";
import { gitInstallHint, useSystem } from "../store/system";
import { basename } from "../lib/format";
import { isImeKey } from "../lib/keys";
import { MIN_GIT } from "../lib/version";
import { toast, trapTab } from "./ui";
import { formatKeys, openRepoDialog, pickFolder } from "./shortcuts";
import { useT } from "../i18n";
import { m } from "../i18n/locales/chrome";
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
  const t = useT(m);
  if (!check || check.kind === "ok") return null;
  return (
    <div className={`welcome-banner ${check.kind === "missing" ? "error" : "warn"}`} role="alert">
      <AlertTriangle size={18} aria-hidden />
      <div>
        <div>{check.kind === "missing" ? t("gitMissing") : t("gitTooOldBanner", { version: check.version, min: MIN_GIT.join(".") })}</div>
        <div className="small">{gitInstallHint(os)}</div>
      </div>
    </div>
  );
}

/** Saved tabs that could not be restored at startup (path gone, drive not mounted…). */
function MissingTabs() {
  const missing = useRepos((s) => s.missing);
  const t = useT(m);
  if (missing.length === 0) return null;
  return (
    <>
      <div className="welcome-section">{t("welcomeMissingSection")}</div>
      <div className="welcome-recent">
        {missing.map((p) => (
          <div key={p} className="welcome-recent-item unavailable" title={p}>
            <AlertTriangle size={18} aria-hidden />
            <div className="welcome-recent-text">
              <div className="ellipsis">{basename(p)}</div>
              <div className="faint small ellipsis">{p}</div>
            </div>
            <button className="icon-btn" title={t("welcomeRetryOpen")} aria-label={t("welcomeRetryOpen")} onClick={() => void useRepos.getState().openRepo(p)}>
              <RotateCw size={16} />
            </button>
            <button className="icon-btn" title={t("welcomeForgetMissing")} aria-label={t("welcomeForgetMissing")} onClick={() => useRepos.getState().forgetMissing(p)}>
              <X size={16} />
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
  const t = useT(m);

  const initRepo = async () => {
    const dir = await pickFolder(m.t("initPickFolder"));
    if (!dir) return;
    try {
      await git.initRepo(dir);
      toast.ok(m.t("initDone", { dir }));
      await useRepos.getState().openRepo(dir);
    } catch (e) {
      toast.error(m.t("initFailed", { error: errMsg(e) }));
    }
  };

  return (
    <div className="welcome">
      <div className="welcome-card">
        <div className="welcome-brand">
          <GitBranch size={34} />
          <div>
            <div className="welcome-title">GitDiff</div>
            <div className="muted">{t("welcomeTagline")}</div>
          </div>
        </div>
        <GitBanner />
        <div className="welcome-actions">
          <button className="welcome-action" onClick={() => void openRepoDialog()}>
            <FolderOpen size={22} />
            <span>{t("welcomeOpenRepo")}</span>
            <span className="faint small">{formatKeys(["mod", "O"])}</span>
          </button>
          <button className="welcome-action" onClick={() => setCloning(true)}>
            <Download size={22} />
            <span>{t("welcomeCloneRepo")}</span>
            <span className="faint small">{t("welcomeFromUrl")}</span>
          </button>
          <button className="welcome-action" onClick={() => void initRepo()}>
            <FolderPlus size={22} />
            <span>{t("welcomeInitRepo")}</span>
            <span className="faint small">git init</span>
          </button>
        </div>
        <MissingTabs />
        <div className="welcome-section">{t("welcomeRecentSection")}</div>
        {recent.length === 0 ? (
          <div className="welcome-empty faint">{t("welcomeNoRecent")}</div>
        ) : (
          <div className="welcome-recent">
            {recent.map((r) => (
              <div key={r} className="welcome-recent-item" title={r} onClick={() => void useRepos.getState().openRepo(r)}>
                <FolderGit2 size={18} />
                <div className="welcome-recent-text">
                  <div className="ellipsis">{basename(r)}</div>
                  <div className="faint small ellipsis">{r}</div>
                </div>
                <button
                  className="icon-btn"
                  title={t("welcomeRemoveRecent")}
                  aria-label={t("welcomeRemoveRecent")}
                  onClick={(e) => {
                    e.stopPropagation();
                    setSettings({ recent: recent.filter((x) => x !== r) });
                  }}
                >
                  <X size={16} />
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="welcome-hint faint small">
          {t("welcomeCliHintBefore")} <code>gd .</code> {t("welcomeCliHintAfter")}
          <button className="btn btn-sm welcome-cli" onClick={() => void installCli()} title={t("welcomeInstallCliTitle")}>
            <Terminal size={15} />
            {t("welcomeInstallCli")}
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
  const t = useT(m);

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
    const p = await pickFolder(m.t("clonePickParent"));
    if (p) setParent(p);
  };
  const submit = async () => {
    const u = url.trim();
    const n = name.trim();
    if (!u) return setError(m.t("cloneErrNoUrl"));
    if (u.length > 2048 || /\s/.test(u)) return setError(m.t("cloneErrBadUrl"));
    if (!parent) return setError(m.t("cloneErrNoParent"));
    if (!validFolderName(n)) return setError(m.t("cloneErrBadName"));
    setError(null);
    setBusy(true);
    try {
      const path = await trackGlobalGitOp(m.t("cloneTitle"), () => git.cloneRepo(u, parent, n));
      saveParent(parent);
      toast.ok(m.t("cloneDone", { name: n }));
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
        aria-label={t("cloneTitle")}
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
        <div className="dialog-title">{t("cloneTitle")}</div>
        <label className="dialog-field">
          <span>{t("cloneUrlLabel")}</span>
          <input
            ref={urlRef}
            value={url}
            disabled={busy}
            spellCheck={false}
            placeholder={t("cloneUrlPlaceholder")}
            onChange={(e) => setUrl(e.target.value)}
          />
        </label>
        <div className="dialog-field">
          <span>{t("cloneParentLabel")}</span>
          <div className="gd-path-row">
            <input value={parent} readOnly placeholder={t("cloneParentPlaceholder")} onClick={() => !busy && void browse()} />
            <button className="btn" disabled={busy} onClick={() => void browse()}>
              <FolderOpen size={16} />
              {t("cloneBrowse")}
            </button>
          </div>
        </div>
        <label className="dialog-field">
          <span>{t("cloneNameLabel")}</span>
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
        {target && <div className="faint small ellipsis" title={target}>{t("cloneTarget", { path: target })}</div>}
        {error && <div className="dialog-error gd-pre">{error}</div>}
        <div className="dialog-buttons">
          <button className="btn" disabled={busy} onClick={close}>{t("cloneCancel")}</button>
          <button className="btn btn-primary" disabled={busy} onClick={() => void submit()}>
            {busy && <LoaderCircle size={16} className="spin" />}
            {busy ? t("cloneCloning") : t("cloneSubmit")}
          </button>
        </div>
      </div>
    </div>
  );
}
