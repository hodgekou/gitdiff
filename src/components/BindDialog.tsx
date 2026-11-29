// "绑定 GitHub 账号" dialog: account, SSH alias, commit name / email (noreply by default).
// Opened via openBindDialog() (store/accounts.ts); mounted once in App.
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { LoaderCircle } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import type { GithubAccount } from "../api/accounts";
import { closeBindDialog, ensureAccounts, fetchNoreply, useAccounts, useBindDialog, type BindDialogReq } from "../store/accounts";
import { useRepos } from "../store/repo";
import * as ops from "../store/ops";
import { findAccount, identityNames, isNoreplyEmail, sameLogin, suggestedEmail, validateBind } from "../lib/accountsView";
import { isImeKey } from "../lib/keys";
import { basename } from "../lib/format";
import { Modal } from "./SettingsDialog";
import { openSettingsAt } from "./shortcuts";

export default function BindDialogHost() {
  const req = useBindDialog((s) => s.req);
  // key: every open starts from fresh defaults
  return req ? <BindDialog key={`${req.root}\n${req.login ?? ""}`} req={req} /> : null;
}

function BindDialog({ req }: { req: BindDialogReq }) {
  const { root } = req;
  const binding = useRepos((s) => s.repos[root]?.binding);
  const repoName = useRepos((s) => s.repos[root]?.info.name ?? basename(root));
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
  const [emailTouched, setEmailTouched] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const [fetching, setFetching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Initial account once the options are known: requested > bound > first detected.
  useEffect(() => {
    if (login || options.length === 0) return;
    const pick = findAccount(options, req.login) ?? findAccount(options, binding?.login) ?? options[0];
    setLogin(pick.login);
  }, [options, login, req.login, binding]);

  const account = findAccount(options, login);

  // Account changed: alias, name and email defaults follow it (unless the user edited them).
  useEffect(() => {
    if (!account) return;
    const sameAsBound = sameLogin(binding?.login, account.login);
    setAlias(sameAsBound && binding && account.aliases.includes(binding.alias) ? binding.alias : account.aliases[0] ?? "");
    if (!nameTouched) setName(sameAsBound && binding?.userName ? binding.userName : account.login);
    if (emailTouched) return;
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
    setSaving(true);
    const ok = await ops.bindAccount(root, bind);
    setSaving(false);
    if (ok) closeBindDialog();
  };

  const noAccounts = !loading && report !== null && options.length === 0;
  const emailHintText = !isNoreplyEmail(email) && email.trim() ? "建议使用 noreply 邮箱，避免公开真实邮箱" : hint;

  return (
    <Modal title={`绑定 GitHub 账号 · ${repoName}`} onClose={close} width={480}>
      <form
        className="acc-form"
        onSubmit={(e) => void submit(e)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && isImeKey(e)) e.preventDefault(); // Enter commits the IME candidate
        }}
      >
        <div className="dialog-message">
          此仓库的提交会使用下面的身份，推送 / 拉取走所选的 SSH 别名。设置写入仓库自己的 git 配置，终端里的 git 同样生效；提交前会校验作者邮箱。
        </div>
        {options.length === 0 && loading && (
          <div className="faint small" role="status">
            <LoaderCircle size={13} className="spin" aria-hidden /> 正在检测账号（最多约 8 秒）…
          </div>
        )}
        {noAccounts && (
          <div className="acc-error small" role="alert">
            未检测到 GitHub 账号。先在 ~/.ssh/config 中添加 Host 别名，
            <button
              type="button"
              className="acc-link"
              onClick={() => {
                closeBindDialog();
                openSettingsAt("accounts");
              }}
            >
              查看说明
            </button>
          </div>
        )}
        {options.length > 0 && (
          <>
            <label className="dialog-field">
              <span>账号</span>
              <select className="gd-select" value={login} onChange={(e) => setLogin(e.target.value)} ref={selectRef}>
                {options.map((a) => (
                  <option key={a.login} value={a.login}>
                    @{a.login}
                    {identityNames(a.identityFiles).length ? `（${identityNames(a.identityFiles).join("、")}）` : ""}
                  </option>
                ))}
              </select>
            </label>
            {account && account.aliases.length > 1 && (
              <label className="dialog-field">
                <span>SSH 别名</span>
                <select className="gd-select" value={alias} onChange={(e) => setAlias(e.target.value)}>
                  {account.aliases.map((a) => (
                    <option key={a} value={a}>{a}</option>
                  ))}
                </select>
              </label>
            )}
            {account && account.aliases.length === 1 && (
              <div className="small">
                <span className="faint">SSH 别名 </span>
                <code className="acc-code">{alias}</code>
              </div>
            )}
            <label className="dialog-field">
              <span>提交姓名（user.name）</span>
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
                提交邮箱（user.email）
                {fetching && (
                  <>
                    {" "}
                    <LoaderCircle size={11} className="spin" aria-hidden /> 正在获取 noreply 邮箱…
                  </>
                )}
              </span>
              <input
                value={email}
                spellCheck={false}
                maxLength={254}
                placeholder="ID+login@users.noreply.github.com"
                onChange={(e) => {
                  setEmailTouched(true);
                  setEmail(e.target.value);
                }}
              />
              {emailHintText && <span className={`small ${isNoreplyEmail(email) ? "faint" : "acc-warn-text"}`}>{emailHintText}</span>}
            </label>
          </>
        )}
        {error && <div className="dialog-error" role="alert">{error}</div>}
        <div className="dialog-buttons">
          <button type="button" className="btn" onClick={close} disabled={saving}>取消</button>
          <button type="submit" className="btn btn-primary" disabled={saving || !account}>
            {saving ? "绑定中…" : "绑定"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
