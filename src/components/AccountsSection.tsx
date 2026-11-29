// Settings → "GitHub 账号" page: accounts detected from ~/.ssh/config host aliases (read-only; adding an
// account means adding a Host alias by hand, explained in the help text). Layout classes: settings.css.
import { useEffect } from "react";
import { KeyRound, LoaderCircle, RefreshCw, UserRound } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { loadAccounts, useAccounts } from "../store/accounts";
import { failedProbes, identityNames, probeView } from "../lib/accountsView";
import { useT } from "../i18n";
import { m } from "../i18n/locales/settings";

const SSH_EXAMPLE = `Host github-personal
  HostName github.com
  User git
  IdentityFile ~/.ssh/id_ed25519_personal
  IdentitiesOnly yes`;

function Chip({ status, title }: { status: string; title?: string }) {
  const v = probeView(status);
  return (
    <span className={`acc-chip acc-${v.tone}`} title={title}>
      {v.label}
    </span>
  );
}

export default function AccountsSection() {
  const t = useT(m);
  const { report, loading, error } = useAccounts(useShallow((s) => ({ report: s.report, loading: s.loading, error: s.error })));

  useEffect(() => {
    if (!useAccounts.getState().report && !useAccounts.getState().loading) void loadAccounts();
  }, []);

  const failed = report ? failedProbes(report.probes) : [];
  const sep = t("listSep");
  return (
    <>
      <p className="set-intro">{t("accountsDesc")}</p>

      <section className="set-group" aria-labelledby="acc-group-title">
        <div className="set-group-head">
          <div className="set-group-text">
            <h3 className="set-group-title" id="acc-group-title">{t("groupAccounts")}</h3>
            {report && (
              <p className="set-group-desc ellipsis" title={report.sshConfig ?? undefined}>
                {report.sshConfig ? t("sshConfig", { path: report.sshConfig }) : t("noSshConfig")}
              </p>
            )}
          </div>
          <div className="set-group-aside">
            <button className="btn btn-sm" disabled={loading} onClick={() => void loadAccounts(true)} aria-busy={loading}>
              {loading ? <LoaderCircle size={14} className="spin" aria-hidden /> : <RefreshCw size={14} aria-hidden />}
              {t("rescan")}
            </button>
          </div>
        </div>
        <div className="set-card">
          {loading && (
            <div className="set-msg" role="status">
              <LoaderCircle size={14} className="spin" aria-hidden />
              {t("probing")}
            </div>
          )}
          {error && !loading && (
            <div className="set-msg error" role="alert">{t("detectFailed", { error })}</div>
          )}
          {report && report.accounts.length === 0 && !loading && (
            <div className="set-empty">
              <UserRound size={22} aria-hidden />
              <div className="set-empty-title">{t("noAccounts")}</div>
              <div className="set-empty-hint">{t("noAccountsHint")}</div>
            </div>
          )}
          {report && report.accounts.length > 0 && (
            <ul className="set-list" aria-labelledby="acc-group-title">
              {report.accounts.map((a) => {
                const keys = identityNames(a.identityFiles);
                return (
                  <li key={a.login} className="set-item">
                    <span className="set-item-icon" aria-hidden>
                      <UserRound size={15} />
                    </span>
                    <div className="set-item-text">
                      <div className="set-item-title">
                        <span className="ellipsis">@{a.login}</span>
                        <Chip status="ok" />
                      </div>
                      <div className="set-item-sub set-acc-meta">
                        <span>{t("aliases")}</span>
                        {a.aliases.map((al, i) => (
                          <code key={al} className="acc-code" title={i === 0 ? t("defaultAlias") : undefined}>
                            {al}
                          </code>
                        ))}
                      </div>
                      {keys.length > 0 && (
                        <div className="set-item-sub set-acc-meta">
                          <span>{t("keys")}</span>
                          <span className="ellipsis">{keys.join(sep)}</span>
                        </div>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </section>

      {failed.length > 0 && (
        <section className="set-group" aria-labelledby="acc-failed-title">
          <div className="set-group-head">
            <div className="set-group-text">
              <h3 className="set-group-title" id="acc-failed-title">{t("groupFailed")}</h3>
            </div>
          </div>
          <ul className="set-card set-list" aria-labelledby="acc-failed-title">
            {failed.map((p) => (
              <li key={p.alias} className="set-item set-item-top">
                <span className="set-item-icon" aria-hidden>
                  <KeyRound size={15} />
                </span>
                <div className="set-item-text">
                  <div className="set-item-title">
                    <code className="acc-code">{p.alias}</code>
                    <Chip status={p.status} />
                  </div>
                  {p.message && <div className="set-item-sub set-acc-msg">{p.message}</div>}
                  {p.identityFiles.length > 0 && (
                    <div className="set-item-sub set-acc-meta">
                      <span>{t("keys")}</span>
                      <span className="ellipsis">{identityNames(p.identityFiles).join(sep)}</span>
                    </div>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      <details className="set-card set-details">
        <summary>{t("howToAdd")}</summary>
        <div className="set-details-body">
          <p>{t("howToAddText")}</p>
          <pre className="set-pre">{SSH_EXAMPLE}</pre>
        </div>
      </details>
    </>
  );
}
