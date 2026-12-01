// "绑定 GitHub 账号" dialog: account, SSH alias, commit name / email (noreply by default).
// Opened via openBindDialog() (store/accounts.ts); mounted once in App. With no repo
// (openDefaultAccountDialog) the same form edits the default account kept in the settings.
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { LoaderCircle } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import type { GithubAccount } from "../api/accounts";
import { closeBindDialog, ensureAccounts, fetchNoreply, useAccounts, useBindDialog, type BindDialogReq } from "../store/accounts";
import { useRepos } from "../store/repo";
import { useSettings } from "../store/settings";
import * as ops from "../store/ops";
import { findAccount, identityNames, isNoreplyEmail, sameLogin, suggestedEmail, validateBind } from "../lib/accountsView";
import { isImeKey } from "../lib/keys";
import { basename } from "../lib/format";
import { Modal } from "./SettingsDialog";
import { toast } from "./ui";
import { openSettingsAt } from "./shortcuts";
import { useT } from "../i18n";
import { m } from "../i18n/locales/chrome";

export default function BindDialogHost() {
  const req = useBindDialog((s) => s.req);
  // key: every open starts from fresh defaults
  return req ? <BindDialog key={`${req.root ?? ""}\n${req.login ?? ""}`} req={req} /> : null;
}

function BindDialog({ req }: { req: BindDialogReq }) {
  const { root } = req;
  const repoBinding = useRepos((s) => (root ? s.repos[root]?.binding : undefined));
  const repoName = useRepos((s) => (root ? s.repos[root]?.info.name ?? basename(root) : ""));
  const defaultAccount = useSettings((s) => s.defaultAccount);
  // What the form starts from: the repo's binding, or the stored default account.
  const binding = useMemo(
    () =>
      root
        ? repoBinding
        : defaultAccount && { login: defaultAccount.login, alias: defaultAccount.alias, userName: defaultAccount.name, expectedEmail: defaultAccount.email },
    [root, repoBinding, defaultAccount],
  );
  const { report, loading } = useAccounts(useShallow((s) => ({ report: s.report, loading: s.loading })));

  useEffect(() => {
    ensureAccounts();
  }, []);

  // Detected accounts, plus the currently bound one if it is no longer detected (so re-binding works).
  const options = useMemo<GithubAccount[]>(() => {
    const list = [...(report?.accounts ?? [])];
    if (binding && !findAccount(list, binding.login)) list.push({ login: binding.login, aliases: [binding.alias], identityFiles: [] });
    return list;
  }, [report, binding]);

  const [login, setLogin] = useState<string>("");
  const [alias, setAlias] = useState("");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  const emailDrafts = useRef(new Map<string, string>());
  const [hint, setHint] = useState<string | null>(null);
  const [fetching, setFetching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const t = useT(m);

  // Initial account once the options are known: requested > bound > first detected.
  useEffect(() => {
    if (login || options.length === 0) return;
    const pick = findAccount(options, req.login) ?? findAccount(options, binding?.login) ?? options[0];
    setLogin(pick.login);
  }, [options, login, req.login, binding]);

  const account = findAccount(options, login);

  // Keep a manually edited name across accounts and an email draft for each login.
  useEffect(() => {
    if (!account) return;
    const sameAsBound = sameLogin(binding?.login, account.login);
    setAlias(sameAsBound && binding && account.aliases.includes(binding.alias) ? binding.alias : account.aliases[0] ?? "");
    if (!nameTouched) setName(sameAsBound && binding?.userName ? binding.userName : account.login);
    const key = account.login.toLowerCase();
    const draft = emailDrafts.current.get(key);
    if (draft !== undefined) {
      setEmail(draft);
      setHint(null);
      return;
    }
    if (sameAsBound && binding?.expectedEmail) {
      setEmail(binding.expectedEmail);
      setHint(null);
      return;
    }
    let live = true;
    setFetching(true);
    setEmail("");
    setHint(null);
    void fetchNoreply(account.login).then((noreply) => {
      if (!live) return;
      setFetching(false);
      if (emailDrafts.current.has(key)) return;
      const s = suggestedEmail(noreply);
      setEmail((cur) => cur || s.email);
      setHint(s.hint);
    });
    return () => {
      live = false;
      setFetching(false);
    };
    // defaults follow the chosen account only (not every binding refresh)
  }, [account?.login]);

  // First control gets focus once the accounts are known (the modal box has it until then).
  const selectRef = useRef<HTMLSelectElement>(null);
  const focused = useRef(false);
  useEffect(() => {
    if (focused.current || !selectRef.current) return;
    focused.current = true;
    selectRef.current.focus({ preventScroll: true });
  }, [options.length]);

  const close = () => {
    if (!saving) closeBindDialog();
  };

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (saving) return;
    const bind = { login, alias, name: name.trim(), email: email.trim() };
    const err = validateBind(bind);
    if (err) return setError(err);
    setError(null);
    if (!root) {
      useSettings.getState().set({ defaultAccount: bind });
      toast.ok(t("bindDefaultSaved", { login }));
      closeBindDialog();
      return;
    }
    setSaving(true);
    const ok = await ops.bindAccount(root, bind);
    setSaving(false);
    if (ok) closeBindDialog();
  };

  const noAccounts = !loading && report !== null && options.length === 0;
  const emailHintText = !isNoreplyEmail(email) && email.trim() ? t("bindNoreplyAdvice") : hint;

  return (
    <Modal title={root ? t("bindTitle", { repo: repoName }) : t("bindDefaultTitle")} onClose={close} width={480}>
      <form
        className="acc-form"
        onSubmit={(e) => void submit(e)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && isImeKey(e)) e.preventDefault(); // Enter commits the IME candidate
        }}
      >
        <div className="dialog-message">
          {t(root ? "bindIntro" : "bindDefaultIntro")}
        </div>
        {options.length === 0 && loading && (
          <div className="faint small" role="status">
            <LoaderCircle size={15} className="spin" aria-hidden /> {t("bindDetecting")}
          </div>
        )}
        {noAccounts && (
          <div className="acc-error small" role="alert">
            {t("bindNoAccounts")}
            <button
              type="button"
              className="acc-link"
              onClick={() => {
                closeBindDialog();
                openSettingsAt("accounts");
              }}
            >
              {t("bindSeeHelp")}
            </button>
          </div>
        )}
        {options.length > 0 && (
          <>
            <label className="dialog-field">
              <span>{t("bindAccount")}</span>
              <select className="gd-select" value={login} onChange={(e) => setLogin(e.target.value)} ref={selectRef}>
                {options.map((a) => (
                  <option key={a.login} value={a.login}>
                    @{a.login}
                    {identityNames(a.identityFiles).length ? t("bindIdentityList", { names: identityNames(a.identityFiles).join(t("bindIdentitySep")) }) : ""}
                  </option>
                ))}
              </select>
            </label>
            {account && account.aliases.length > 1 && (
              <label className="dialog-field">
                <span>{t("bindSshAlias")}</span>
                <select className="gd-select" value={alias} onChange={(e) => setAlias(e.target.value)}>
                  {account.aliases.map((a) => (
                    <option key={a} value={a}>{a}</option>
                  ))}
                </select>
              </label>
            )}
            {account && account.aliases.length === 1 && (
              <div className="small">
                <span className="faint">{t("bindSshAlias")} </span>
                <code className="acc-code">{alias}</code>
              </div>
            )}
            <label className="dialog-field">
              <span>{t("bindUserName")}</span>
              <input
                value={name}
                spellCheck={false}
                maxLength={200}
                onChange={(e) => {
                  setNameTouched(true);
                  setName(e.target.value);
                }}
              />
            </label>
            <label className="dialog-field">
              <span>
                {t("bindUserEmail")}
                {fetching && (
                  <>
                    {" "}
                    <LoaderCircle size={12} className="spin" aria-hidden /> {t("bindFetchingNoreply")}
                  </>
                )}
              </span>
              <input
                value={email}
                spellCheck={false}
                maxLength={254}
                placeholder="ID+login@users.noreply.github.com"
                onChange={(e) => {
                  emailDrafts.current.set(login.toLowerCase(), e.target.value);
                  setHint(null);
                  setEmail(e.target.value);
                }}
              />
              {emailHintText && <span className={`small ${isNoreplyEmail(email) ? "faint" : "acc-warn-text"}`}>{emailHintText}</span>}
            </label>
          </>
        )}
        {error && <div className="dialog-error" role="alert">{error}</div>}
        <div className="dialog-buttons">
          <button type="button" className="btn" onClick={close} disabled={saving}>{t("bindCancel")}</button>
          <button type="submit" className="btn btn-primary" disabled={saving || !account}>
            {saving ? t("bindSaving") : t(root ? "bindSubmit" : "bindDefaultSubmit")}
          </button>
        </div>
      </form>
    </Modal>
  );
}
