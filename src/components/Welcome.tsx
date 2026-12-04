// New-tab page: open / clone / init a repository, recent repositories.
import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Check, Download, FolderGit2, FolderOpen, FolderPlus, GitBranch, LoaderCircle, Plus, RefreshCw, RotateCw, Terminal, X } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { git, errMsg } from "../api/git";
import { ssh, type SshHost } from "../api/ssh";
import { useRepos } from "../store/repo";
import { useSettings } from "../store/settings";
import { ensureSsh, loadSsh, openAddDialog, openAddKeyDialog, patchHost, useSsh } from "../store/ssh";
import { installCli, trackGlobalGitOp } from "../store/ops";
import { gitInstallHint, useSystem } from "../store/system";
import { basename } from "../lib/format";
import { isImeKey } from "../lib/keys";
import { defaultCloneHost, effectiveCloneUrl, parseGithubCloneInput, statusText, visibleSshHosts } from "../lib/sshView";
import { parseCloneProgress, type CloneProgress } from "../lib/cloneProgress";
import { MIN_GIT } from "../lib/version";
import { Modal } from "./SettingsDialog";
import { toast } from "./ui";
import { formatKeys, openRepoDialog, openSettingsAt, pickFolder } from "./shortcuts";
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

function GithubAccounts() {
  const t = useT(m);
  const { report, loading } = useSsh(useShallow((s) => ({ report: s.report, loading: s.loading })));
  const [trusting, setTrusting] = useState<string | null>(null);

  useEffect(() => {
    ensureSsh();
  }, []);

  const hosts = report ? visibleSshHosts(report.hosts) : [];

  const finishAuth = async (h: SshHost) => {
    if (h.status === "denied") {
      openAddKeyDialog(h.alias);
      return;
    }
    if (h.status === "unknownHostKey") {
      setTrusting(h.alias);
      try {
        const updated = await ssh.trustGithubHost(h.alias);
        patchHost(updated);
        if (updated.status === "denied") openAddKeyDialog(h.alias);
        else if (updated.status === "ok") void loadSsh(true);
      } catch (e) {
        toast.error(errMsg(e));
      } finally {
        setTrusting(null);
      }
      return;
    }
    openSettingsAt("ssh");
  };

  return (
    <section className="welcome-github" aria-label={t("welcomeSshTitle")}>
      <div className="welcome-github-head">
        <div className="welcome-github-title">
          <strong>{t("welcomeSshTitle")}</strong>
          <button
            className="icon-btn"
            disabled={loading}
            title={t("welcomeSshRefresh")}
            aria-label={t("welcomeSshRefresh")}
            onClick={() => void loadSsh(true)}
          >
            {loading ? <LoaderCircle size={15} className="spin" /> : <RefreshCw size={15} />}
          </button>
        </div>
        <div className="welcome-github-actions">
          <button className="btn btn-primary" onClick={openAddDialog}>
            <Plus size={15} aria-hidden />
            {t("welcomeSshAdd")}
          </button>
          <button className="btn" onClick={() => openSettingsAt("ssh")}>
            {t("welcomeSshManage")}
          </button>
        </div>
      </div>
      {hosts.length > 0 && (
        <div className="welcome-ssh-list">
          {hosts.map((h) => (
            <div key={h.alias} className="welcome-ssh-item">
              {h.status === "ok" ? (
                <>
                  <span className="welcome-ssh-account">
                    <Check size={14} aria-hidden />@{h.login}
                  </span>
                  <code className="welcome-ssh-alias">{h.alias}</code>
                </>
              ) : (
                <>
                  <code className="welcome-ssh-alias">{h.alias}</code>
                  <span className="welcome-ssh-pending ellipsis" title={h.message ?? undefined}>
                    {statusText(h)}
                  </span>
                  <button
                    className="btn btn-sm"
                    disabled={trusting === h.alias}
                    onClick={() => void finishAuth(h)}
                  >
                    {trusting === h.alias && <LoaderCircle size={13} className="spin" aria-hidden />}
                    {t("welcomeSshAuth")}
                  </button>
                </>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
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
        <GithubAccounts />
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

const PHASE_LABEL = {
  remote: "clonePhaseRemote",
  receiving: "clonePhaseReceiving",
  resolving: "clonePhaseResolving",
  checkout: "clonePhaseCheckout",
} as const;

/** Bar + "Receiving objects 45% · 12.34 MiB | 3.10 MiB/s"; moving stripe until git gives a percentage. */
function CloneProgressBar({ progress }: { progress: CloneProgress | null }) {
  const t = useT(m);
  const overall = progress?.overall ?? null;
  const text = progress
    ? [t(PHASE_LABEL[progress.phase]) + (progress.percent !== null ? ` ${progress.percent}%` : ""), progress.detail].filter(Boolean).join(" · ")
    : t("cloneConnecting");
  return (
    <div className="clone-progress">
      <div
        className={`clone-progress-track${overall === null ? " indeterminate" : ""}`}
        role="progressbar"
        aria-label={t("cloneCloning")}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={overall ?? undefined}
        aria-valuetext={text}
      >
        <i style={overall !== null ? { width: `${overall}%` } : undefined} />
      </div>
      <div className="faint small ellipsis" title={text}>{text}</div>
    </div>
  );
}

function CloneDialog({ onClose }: { onClose: () => void }) {
  const [url, setUrl] = useState("");
  const [parent, setParent] = useState(loadParent);
  const [name, setName] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  const [pickedAlias, setPickedAlias] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<CloneProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const urlRef = useRef<HTMLInputElement>(null);
  const t = useT(m);
  const { report, sshLoading } = useSsh(useShallow((s) => ({ report: s.report, sshLoading: s.loading })));

  useEffect(() => {
    ensureSsh();
    const id = window.setTimeout(() => urlRef.current?.focus({ preventScroll: true }), 0);
    return () => window.clearTimeout(id);
  }, []);
  useEffect(() => {
    if (!nameTouched) setName(repoNameFromUrl(url));
  }, [url, nameTouched]);

  const allAliases = (report?.hosts ?? []).map((h) => h.alias);
  const okHosts = (report?.hosts ?? []).filter((h) => h.status === "ok");
  const parsed = parseGithubCloneInput(url, allAliases);
  const selectedAlias =
    pickedAlias !== null && (pickedAlias === "" || okHosts.some((h) => h.alias === pickedAlias))
      ? pickedAlias
      : defaultCloneHost(okHosts, parsed);
  const sshAliasForClone = parsed.kind === "github" && selectedAlias ? selectedAlias : null;
  const finalUrl = effectiveCloneUrl(url, sshAliasForClone ?? "", allAliases);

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
    const u = finalUrl.trim();
    const n = name.trim();
    if (!url.trim()) return setError(m.t("cloneErrNoUrl"));
    if (u.length > 2048 || /\s/.test(u) || parsed.kind === "empty") return setError(m.t("cloneErrBadUrl"));
    if (!parent) return setError(m.t("cloneErrNoParent"));
    if (!validFolderName(n)) return setError(m.t("cloneErrBadName"));
    setError(null);
    setProgress(null);
    setBusy(true);
    const onProgress = (line: string) => {
      const p = parseCloneProgress(line);
      if (p) setProgress(p);
    };
    try {
      const path = await trackGlobalGitOp(m.t("cloneTitle"), () => git.cloneRepo(u, parent, n, sshAliasForClone, onProgress));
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
    <Modal title={t("cloneTitle")} onClose={close} width={540}>
      <div
        className="clone-dialog"
        onKeyDown={(e) => {
          if (isImeKey(e)) return;
          if (e.key === "Enter" && !busy && !(e.target instanceof HTMLButtonElement) && !(e.target instanceof HTMLSelectElement)) {
            e.preventDefault();
            void submit();
          }
        }}
      >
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
          <span>{t("cloneSshLabel")}</span>
          <div className="gd-path-row">
            {okHosts.length > 0 ? (
              <select
                className="set-select clone-ssh-select"
                aria-label={t("cloneSshLabel")}
                value={parsed.kind === "other" ? "" : selectedAlias}
                disabled={busy || parsed.kind === "other"}
                onChange={(e) => setPickedAlias(e.target.value)}
              >
                {okHosts.map((h) => (
                  <option key={h.alias} value={h.alias}>
                    @{h.login} ({h.alias})
                  </option>
                ))}
                <option value="">{t("cloneSshNone")}</option>
              </select>
            ) : (
              <div className="clone-ssh-empty faint small">
                {!report && sshLoading && <LoaderCircle size={14} className="spin" aria-hidden />}
                <span>{t("cloneSshEmpty")}</span>
              </div>
            )}
            <button type="button" className="btn" disabled={busy} onClick={openAddDialog}>
              <Plus size={15} aria-hidden />
              {t("cloneSshAdd")}
            </button>
          </div>
          {parsed.kind === "other" && <div className="faint small">{t("cloneSshNonGithub")}</div>}
          {parsed.kind === "github" && sshAliasForClone && (
            <div className="clone-ssh-preview small ellipsis" title={finalUrl}>
              {t("cloneSshPreview", { url: finalUrl })}
            </div>
          )}
        </div>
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
        {busy && <CloneProgressBar progress={progress} />}
        {error && <div className="dialog-error gd-pre">{error}</div>}
        <div className="dialog-buttons">
          <button className="btn" disabled={busy} onClick={close}>{t("cloneCancel")}</button>
          <button className="btn btn-primary" disabled={busy} onClick={() => void submit()}>
            {busy && <LoaderCircle size={16} className="spin" />}
            {busy ? t("cloneCloning") : t("cloneSubmit")}
          </button>
        </div>
      </div>
    </Modal>
  );
}
