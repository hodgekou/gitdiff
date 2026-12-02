// "绑定 GitHub 账号" dialog: account, SSH alias, commit name / email (noreply by default).
// Opened via openBindDialog() (store/accounts.ts); mounted once in App. With no repo
// (openDefaultAccountDialog) the same form edits the default account kept in the settings.
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { LoaderCircle } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { closeBindDialog, ensureAccounts, fetchNoreply, useAccounts, useBindDialog, type BindDialogReq } from "../store/accounts";
import { useRepos } from "../store/repo";
import { useSettings } from "../store/settings";
import * as ops from "../store/ops";
import { isNoreplyEmail, profileKey, sshAccounts, sameLogin, suggestedEmail, validateBind } from "../lib/accountsView";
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
  return req ? <BindDialog key={`${req.root ?? ""}\n${req.alias ?? req.login ?? ""}`} req={req} /> : null;
}

function BindDialog({ req }: { req: BindDialogReq }) {
  const { root } = req;
  const repoBinding = useRepos((s) => (root ? s.repos[root]?.binding : undefined));
  const repoName = useRepos((s) => (root ? s.repos[root]?.info.name ?? basename(root) : ""));
  const defaultAccount = useSettings((s) => s.defaultAccount);
  const profiles = useSettings((s) => s.accountProfiles);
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
  const options = useMemo(() => {
    const list = sshAccounts(report);
    if (binding && !list.some((a) => profileKey(a) === profileKey(binding))) {
      list.push({ login: binding.login, alias: binding.alias, identityFiles: [] });
    }
    return list;
  }, [report, binding]);
  const [selected, setSelected] = useState("");
  const account = options.find((a) => profileKey(a) === selected)
    ?? options.find((a) => a.alias === req.alias && sameLogin(a.login, req.login))
    ?? options.find((a) => sameLogin(a.login, req.login))
    ?? options.find((a) => binding && profileKey(a) === profileKey(binding))
    ?? options[0];
  const login = account?.login ?? "";
  const alias = account?.alias ?? "";
  const key = profileKey({ login, alias });
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const nameDrafts = useRef(new Map<string, string>());
  const emailDrafts = useRef(new Map<string, string>());
  const [hint, setHint] = useState<string | null>(null);
  const [fetching, setFetching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const t = useT(m);

  useEffect(() => {
    if (!account) return;
    const current = binding && profileKey(binding) === key ? binding : null;
    const profile = profiles[key];
    setName(nameDrafts.current.get(key) ?? current?.userName ?? profile?.name ?? login);
    const savedEmail = current?.expectedEmail ?? profile?.email;
    const draft = emailDrafts.current.get(key);
    if (draft !== undefined) {
      setEmail(draft);
      setHint(null);
      return;
    }
    if (savedEmail) {
      setEmail(savedEmail);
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
  }, [key]);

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
      useSettings.getState().saveAccountProfile(bind, !req.profile);
      toast.ok(t(req.profile ? "bindProfileSaved" : "bindDefaultSaved", { login }));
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
    <Modal title={root ? t("bindTitle", { repo: repoName }) : req.profile ? t("bindProfileTitle", { login }) : t("bindDefaultTitle")} onClose={close} width={480}>
      <form
        className="acc-form"
        onSubmit={(e) => void submit(e)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && isImeKey(e)) e.preventDefault(); // Enter commits the IME candidate
        }}
      >
        <div className="dialog-message">
          {t(root ? "bindIntro" : req.profile ? "bindProfileIntro" : "bindDefaultIntro")}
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
              <span>{t("bindSshAlias")}</span>
              <select className="gd-select" value={key} onChange={(e) => setSelected(e.target.value)} ref={selectRef}>
                {options.map((a) => (
                  <option key={profileKey(a)} value={profileKey(a)}>{a.alias} (@{a.login})</option>
                ))}
              </select>
            </label>
            <label className="dialog-field">
              <span>{t("bindUserName")}</span>
              <input
                value={name}
                spellCheck={false}
                maxLength={200}
                onChange={(e) => {
                  nameDrafts.current.set(key, e.target.value);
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
                  emailDrafts.current.set(key, e.target.value);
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
            {saving ? t("bindSaving") : t(root ? "bindSubmit" : req.profile ? "bindProfileSubmit" : "bindDefaultSubmit")}
          </button>
        </div>
      </form>
    </Modal>
  );
}
