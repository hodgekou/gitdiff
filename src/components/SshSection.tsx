// Settings › SSH 连接: the ~/.ssh/config Hosts that reach github.com, what GitHub says each one is, and the
// one fix each failing Host needs. Everything is read live from the backend (src/api/ssh.ts); nothing is stored.
import { useEffect, useState } from "react";
import { Check, KeyRound, LoaderCircle, Plus, RefreshCw, Trash2, X } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { ssh, type SshHost } from "../api/ssh";
import { errMsg } from "../api/git";
import { loadSsh, openAddDialog, openAddKeyDialog, patchHost, setSshReport, useSsh } from "../store/ssh";
import { hostAction, statusText, tildify, visibleSshHosts, type HostAction } from "../lib/sshView";
import { confirmDialog, toast } from "./ui";
import { useT } from "../i18n";
import { m } from "../i18n/locales/ssh";
import "../styles/ssh.css";

const ACTION_LABEL = {
  addKey: "actionAddKey",
  fixPerms: "actionFixPerms",
  port443: "actionPort443",
  trustHost: "actionTrustHost",
  fingerprints: "actionFingerprints",
} as const satisfies Record<HostAction, string>;

const openGithub = (page: Parameters<typeof ssh.openGithub>[0]) => void ssh.openGithub(page).catch((e) => toast.error(errMsg(e)));

export default function SshSection() {
  const t = useT(m);
  const { report, loading, error } = useSsh(useShallow((s) => ({ report: s.report, loading: s.loading, error: s.error })));

  useEffect(() => {
    const s = useSsh.getState();
    if (!s.report && !s.loading) void loadSsh();
  }, []);

  const [starting, setStarting] = useState(false);
  const startAgent = async () => {
    setStarting(true);
    try {
      await ssh.startAgent();
      await loadSsh(true);
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setStarting(false);
    }
  };

  const hosts = report ? visibleSshHosts(report.hosts) : [];

  return (
    <>
      {report?.agent === "stopped" && (
        <div className="ssh-notice" role="status">
          <span>{t("agentStopped")}</span>
          <button className="btn btn-sm" disabled={starting} onClick={() => void startAgent()}>
            {starting && <LoaderCircle size={14} className="spin" aria-hidden />}
            {t("agentStart")}
          </button>
        </div>
      )}

      <section className="set-group" aria-labelledby="ssh-hosts-title">
        <div className="set-group-head">
          <div className="set-group-text">
            <h3 className="set-group-title" id="ssh-hosts-title">{t("groupHosts")}</h3>
            <p className="set-group-desc">~/.ssh/config</p>
          </div>
          <div className="set-group-aside">
            <button className="btn btn-sm" disabled={loading} aria-busy={loading} onClick={() => void loadSsh(true)}>
              {loading ? <LoaderCircle size={14} className="spin" aria-hidden /> : <RefreshCw size={14} aria-hidden />}
              {t("verifyAll")}
            </button>
            <button className="btn btn-sm btn-primary" onClick={openAddDialog}>
              <Plus size={14} aria-hidden />
              {t("add")}
            </button>
          </div>
        </div>
        <div className="set-card">
          {!report && loading && (
            <div className="set-msg" role="status">
              <LoaderCircle size={14} className="spin" aria-hidden />
              {t("probing")}
            </div>
          )}
          {error && !loading && <div className="set-msg error" role="alert">{t("loadFailed", { error })}</div>}
          {report && hosts.length === 0 && (
            <div className="set-empty">
              <KeyRound size={22} aria-hidden />
              <div className="set-empty-title">{t("noHosts")}</div>
            </div>
          )}
          {report && hosts.length > 0 && (
            <ul className="set-list" aria-labelledby="ssh-hosts-title">
              {hosts.map((h) => (
                <HostRow key={h.alias} host={h} home={report.home} />
              ))}
            </ul>
          )}
        </div>
        <button className="ssh-link" onClick={() => openGithub("sshKeys")}>{t("manageKeys")}</button>
      </section>
    </>
  );
}

function HostRow({ host, home }: { host: SshHost; home: string }) {
  const t = useT(m);
  const [busy, setBusy] = useState(false);
  const ok = host.status === "ok";
  const action = hostAction(host);
  const key = host.identityFiles[0];

  const fix = async (call: (alias: string) => Promise<SshHost>) => {
    setBusy(true);
    try {
      patchHost(await call(host.alias));
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  const run = (a: HostAction) => {
    if (a === "addKey") openAddKeyDialog(host.alias);
    else if (a === "fixPerms") void fix(ssh.fixKeyPermissions);
    else if (a === "port443") void fix(ssh.usePort443);
    else if (a === "trustHost") void fix(ssh.trustGithubHost);
    else openGithub("fingerprints");
  };
  const remove = async () => {
    if (!host.source) return;
    const confirmed = await confirmDialog({
      title: t("removeHostTitle"),
      message: t("removeHostConfirm", { alias: host.alias, file: tildify(host.source.file, home) }),
      okText: t("removeHost"),
      danger: true,
    });
    if (!confirmed) return;
    setBusy(true);
    try {
      setSshReport(await ssh.remove(host.alias));
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <li className="set-item ssh-row">
      <div className="set-item-text">
        <div className="set-item-title">
          <code className="set-code">{host.alias}</code>
          {ok ? (
            <span className="ssh-status ok">
              <Check size={14} aria-hidden />@{host.login}
            </span>
          ) : (
            <span className="ssh-status bad">
              <X size={14} aria-hidden />
              <span className="ellipsis" title={host.message ?? undefined}>{statusText(host)}</span>
            </span>
          )}
        </div>
        <div className="set-item-sub mono ellipsis" title={key}>{key ? tildify(key, home) : t("noKey")}</div>
      </div>
      {(action || host.source) && (
        <div className="set-item-actions">
          {action && (
            <button className="btn btn-sm" disabled={busy} onClick={() => run(action)}>
              {busy && <LoaderCircle size={14} className="spin" aria-hidden />}
              {t(ACTION_LABEL[action])}
            </button>
          )}
          {host.source && (
            <button className="icon-btn" disabled={busy} title={t("removeHost")} aria-label={t("removeHost")} onClick={() => void remove()}>
              <Trash2 size={15} />
            </button>
          )}
        </div>
      )}
    </li>
  );
}
