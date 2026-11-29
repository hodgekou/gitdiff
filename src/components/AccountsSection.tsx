// Settings → "GitHub 账号" page: accounts detected from ~/.ssh/config host aliases (read-only; adding an
// account means adding a Host alias by hand, explained in the help text) and, with two or more of them,
// the default account that repositories without their own binding get. Layout classes: settings.css.
import { useEffect } from "react";
import { KeyRound, LoaderCircle, RefreshCw, Star, UserRound, X } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { loadAccounts, openDefaultAccountDialog, useAccounts } from "../store/accounts";
import { useSettings } from "../store/settings";
import * as ops from "../store/ops";
import { failedProbes, findAccount, hasMultipleAccounts, identityLine, identityNames, probeView, sameLogin } from "../lib/accountsView";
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

  const def = useSettings((s) => s.defaultAccount);
  const multi = hasMultipleAccounts(report);
  // the default's alias no longer authenticates as that account: applying it would be refused
  const defMissing = !!def && !!report && !findAccount(report.accounts, def.login)?.aliases.includes(def.alias);
  const failed = report ? failedProbes(report.probes) : [];
  const sep = t("listSep");
  return (
    <>
      <p className="set-intro">{t("accountsDesc")}</p>

      {(def || multi) && (
        <section className="set-group" aria-labelledby="acc-default-title">
          <div className="set-group-head">
            <div className="set-group-text">
              <h3 className="set-group-title" id="acc-default-title">{t("groupDefault")}</h3>
              <p className="set-group-desc">{t("defaultDesc")}</p>
            </div>
          </div>
          <div className="set-card">
            <div className="set-item">
              <span className="set-item-icon" aria-hidden>
                <Star size={15} />
              </span>
              <div className="set-item-text">
                <div className="set-item-title">
                  <span className="ellipsis">{def ? `@${def.login}` : t("noDefault")}</span>
                  {def && <code className="acc-code">{def.alias}</code>}
                  {defMissing && <span className="acc-chip acc-warn" title={t("defaultMissingTip")}>{t("defaultMissing")}</span>}
                </div>
                <div className="set-item-sub ellipsis">{def ? identityLine(def.name, def.email) : t("noDefaultHint")}</div>
              </div>
              {def && (
                <div className="set-item-actions set-acc-actions">
                  <button className="btn btn-sm btn-primary" title={t("applyAllTip")} disabled={defMissing} onClick={() => void ops.applyDefaultToAll()}>
                    {t("applyAll")}
                  </button>
                  <button className="btn btn-sm" onClick={() => openDefaultAccountDialog(def.login)}>{t("editDefault")}</button>
                  <button className="icon-btn" title={t("clearDefault")} aria-label={t("clearDefault")} onClick={() => useSettings.getState().set({ defaultAccount: null })}>
                    <X size={15} />
                  </button>
                </div>
              )}
            </div>
          </div>
        </section>
      )}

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
                    {sameLogin(def?.login, a.login) ? (
                      <span className="acc-chip acc-muted">{t("isDefault")}</span>
                    ) : (
                      multi && (
                        <div className="set-item-actions set-acc-actions">
                          <button className="btn btn-sm" onClick={() => openDefaultAccountDialog(a.login)}>{t("setDefault")}</button>
                        </div>
                      )
                    )}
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
