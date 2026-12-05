// Settings › GitHub CLI: whether gh is installed, which accounts it has signed in and whether they still work.
// Read only (src/api/gh.ts): signing in, out or switching gh's active account is left to the terminal; the account
// each repository uses is chosen in the Pull Requests panel.
import { useEffect } from "react";
import { CircleCheck, CircleAlert, LoaderCircle, RefreshCw, Terminal, UserRound } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import type { GhAccount } from "../api/gh";
import { GH_HOST } from "../lib/ghAccount";
import { clearAccess, loadGh, useGh } from "../store/gh";
import { GhCommand, installCommand, LOGIN_COMMAND, upgradeCommand } from "./GhCommand";
import { useT } from "../i18n";
import { m } from "../i18n/locales/gh";
import "../styles/ssh.css";

function sourceLabel(src: string): string {
  if (src === "keyring") return m.t("srcKeyring");
  if (src === "oauth_token" || src.endsWith("hosts.yml")) return m.t("srcFile");
  if (/^[A-Z_]+$/.test(src)) return m.t("srcEnv", { name: src });
  return src;
}

export default function GhSection() {
  const t = useT(m);
  const { status, loading, error } = useGh(useShallow((s) => ({ status: s.status, loading: s.loading, error: s.error })));

  useEffect(() => {
    void loadGh(true);
  }, []);

  const recheck = () => {
    clearAccess();
    void loadGh(true);
  };

  const install = installCommand();
  const upgrade = upgradeCommand();
  const accounts = status?.accounts ?? [];

  return (
    <>
      {!!status?.envTokens.length && (
        <div className="ssh-notice" role="status">
          <span>{t("envToken", { names: status.envTokens.join(", ") })}</span>
        </div>
      )}

      <section className="set-group" aria-labelledby="gh-bin-title">
        <div className="set-group-head">
          <div className="set-group-text">
            <h3 className="set-group-title" id="gh-bin-title">{t("groupGh")}</h3>
            <p className="set-group-desc">{t("groupGhDesc")}</p>
          </div>
          <div className="set-group-aside">
            <button className="btn btn-sm" disabled={loading} aria-busy={loading} onClick={recheck}>
              {loading ? <LoaderCircle size={14} className="spin" aria-hidden /> : <RefreshCw size={14} aria-hidden />}
              {t("recheck")}
            </button>
          </div>
        </div>
        <div className="set-card">
          {!status && loading && (
            <div className="set-msg" role="status">
              <LoaderCircle size={14} className="spin" aria-hidden />
              {t("checking")}
            </div>
          )}
          {error && !loading && <div className="set-msg error" role="alert">{t("loadFailed", { error })}</div>}
          {status && !status.installed && (
            <div className="gh-block">
              {install ? (
                <>
                  <span>{t("notInstalled")}</span>
                  <GhCommand text={install} />
                </>
              ) : (
                <span>{t("notInstalledLinux")}</span>
              )}
              <span className="gh-faint">{t("restartHint")}</span>
            </div>
          )}
          {status?.installed && (
            <div className="set-item">
              <Terminal size={18} className="gh-item-icon" aria-hidden />
              <div className="set-item-text">
                <div className="set-item-title">
                  gh {status.version ?? ""}
                  <span className="gh-pill ok">
                    <CircleCheck size={12} aria-hidden />
                    {t("installed")}
                  </span>
                </div>
                <div className="set-item-sub mono ellipsis" title={status.path ?? undefined}>{status.path}</div>
              </div>
            </div>
          )}
          {status?.installed && !status.multiAccount && (
            <div className="gh-block">
              <span>{t("oldGh")}</span>
              {upgrade && <GhCommand text={upgrade} />}
            </div>
          )}
        </div>
      </section>

      {status?.installed && (
        <section className="set-group" aria-labelledby="gh-acc-title">
          <div className="set-group-head">
            <div className="set-group-text">
              <h3 className="set-group-title" id="gh-acc-title">{t("groupAccounts")}</h3>
              <p className="set-group-desc">{t("groupAccountsDesc")}</p>
            </div>
          </div>
          <div className="set-card">
            {status.error && <div className="set-msg error" role="alert">{t("statusFailed", { error: status.error.message })}</div>}
            {!status.error && accounts.length === 0 && (
              <div className="gh-block">
                <span>{t("noAccounts")}</span>
                <GhCommand text={LOGIN_COMMAND} />
              </div>
            )}
            {accounts.length > 0 && (
              <ul className="set-list" aria-labelledby="gh-acc-title">
                {accounts.map((a) => (
                  <AccountRow key={`${a.host}/${a.login}`} a={a} />
                ))}
              </ul>
            )}
          </div>
          <p className="gh-faint gh-foot">{t("manageHint")}</p>
        </section>
      )}
    </>
  );
}

function AccountRow({ a }: { a: GhAccount }) {
  const t = useT(m);
  const ok = a.state === "success";
  const offline = !ok && a.errorKind === "network";
  const sub = [a.host, a.tokenSource && sourceLabel(a.tokenSource), a.gitProtocol && t("gitProtocol", { p: a.gitProtocol })].filter(Boolean).join(" · ");
  return (
    <li className="set-item set-item-top">
      <UserRound size={18} className="gh-item-icon" aria-hidden />
      <div className="set-item-text">
        <div className="set-item-title gh-acc-title">
          <span>{a.login}</span>
          {ok ? (
            <span className="gh-pill ok">
              <CircleCheck size={12} aria-hidden />
              {t("valid")}
            </span>
          ) : offline ? (
            <span className="gh-pill">
              <CircleAlert size={12} aria-hidden />
              {t("unchecked")}
            </span>
          ) : (
            <span className="gh-pill bad">
              <CircleAlert size={12} aria-hidden />
              {t("invalid")}
            </span>
          )}
          {a.active && <span className="gh-pill accent">{t("ghDefault")}</span>}
          {a.host !== GH_HOST && <span className="gh-pill">{t("otherHost")}</span>}
        </div>
        <div className="set-item-sub">{sub}</div>
        {offline && a.error && <div className="gh-faint">{a.error}</div>}
        {!ok && !offline && (
          <div className="gh-fix">
            {a.error && <div className="gh-faint">{a.error}</div>}
            <span>{t("fixInvalid")}</span>
            <GhCommand text={a.host === GH_HOST ? LOGIN_COMMAND : `gh auth login --hostname ${a.host}`} />
          </div>
        )}
        <details className="gh-scopes">
          <summary>{t("scopes")}</summary>
          <span className="mono">{a.scopes.length ? a.scopes.join(", ") : t("noScopes")}</span>
        </details>
      </div>
    </li>
  );
}
