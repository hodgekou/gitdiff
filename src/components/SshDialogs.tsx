// SSH dialogs: 添加 SSH 连接, 添加公钥到 GitHub, and "<owner/repo> · 推送被拒绝" (switch the remote to another
// SSH host). Opened through store/ssh.ts; mounted once in App, after the settings overlay, so they stack on top of it.
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Check, LoaderCircle, X } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { ssh, type AddRequest, type SshHost } from "../api/ssh";
import { errMsg } from "../api/git";
import {
  closeSshDialog,
  ensureSsh,
  loadSsh,
  openAddDialog,
  openAddKeyDialog,
  patchHost,
  useSsh,
  useSshDialog,
  type SwitchHostRequest,
} from "../store/ssh";
import {
  addBackendError,
  addErrorText,
  addKeyPath,
  appendPreview,
  defaultKeyName,
  hostAction,
  newRemoteUrl,
  otherAccountLogin,
  statusText,
  suggestHost,
  suggestedAliases,
  switchCandidates,
  tildify,
  validateAdd,
  type AddError,
  type AddField,
  type AddForm,
} from "../lib/sshView";
import { isImeKey } from "../lib/keys";
import { Modal } from "./SettingsDialog";
import { pickFolder } from "./shortcuts";
import { toast } from "./ui";
import { useT } from "../i18n";
import { m } from "../i18n/locales/ssh";
import "../styles/settings.css";
import "../styles/ssh.css";

const openGithub = (page: Parameters<typeof ssh.openGithub>[0]) => void ssh.openGithub(page).catch((e) => toast.error(errMsg(e)));

export default function SshDialogHost() {
  const dialog = useSshDialog((s) => s.dialog);
  if (!dialog) return null;
  if (dialog.kind === "add") return <AddDialog />;
  if (dialog.kind === "addKey") return <AddKeyDialog key={dialog.alias} alias={dialog.alias} publicKey={dialog.publicKey} />;
  return <SwitchHostDialog req={dialog} />;
}

// ---------------------------------------------------------------- 添加 SSH 连接
function AddDialog() {
  const t = useT(m);
  const { report, loading } = useSsh(useShallow((s) => ({ report: s.report, loading: s.loading })));
  useEffect(() => {
    ensureSsh();
  }, []);

  const [alias, setAlias] = useState("");
  const [mode, setMode] = useState<"new" | "existing">("new");
  const [dir, setDir] = useState("~/.ssh");
  const [fileDraft, setFileDraft] = useState<string | null>(null); // null: follows the Host
  const [passphrase, setPassphrase] = useState("");
  const [existingDraft, setExistingDraft] = useState("");
  const [configDraft, setConfigDraft] = useState("");
  const [touched, setTouched] = useState<Partial<Record<AddField, boolean>>>({});
  const [serverErr, setServerErr] = useState<{ field: AddField; error: AddError } | null>(null);
  const [saving, setSaving] = useState(false);
  // the modal focuses its box once mounted (after this child's effects): take focus back on the next tick
  const hostInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const id = window.setTimeout(() => hostInput.current?.focus({ preventScroll: true }), 0);
    return () => window.clearTimeout(id);
  }, []);

  const spare = report?.spareKeys ?? [];
  const configFiles = report?.configFiles ?? [];
  const existingKey = spare.includes(existingDraft) ? existingDraft : (spare[0] ?? "");
  const configFile = configFiles.includes(configDraft) ? configDraft : (configFiles[0] ?? "");
  const form: AddForm = { alias, mode: spare.length ? mode : "new", dir, file: fileDraft ?? defaultKeyName(alias), existingKey };
  const errors = validateAdd(form, report);
  const invalid = Object.keys(errors).length > 0 || !configFile;
  const keyPath = addKeyPath(form);
  const home = report?.home;

  const edited = (field: AddField) => {
    setTouched((s) => (s[field] ? s : { ...s, [field]: true }));
    setServerErr(null);
  };
  const errorOf = (field: AddField): string | null => {
    if (serverErr?.field === field) return addErrorText(serverErr.error);
    const e = errors[field];
    const shown = touched[field] || (field === "file" && touched.alias);
    return e && shown ? addErrorText(e) : null;
  };

  const chooseDir = async () => {
    const p = await pickFolder(t("fieldDir"));
    if (!p) return;
    setDir(tildify(p, home));
    edited("dir");
  };

  const close = () => {
    if (!saving) closeSshDialog();
  };

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (saving || invalid) return;
    const req: AddRequest = {
      alias: form.alias.trim(),
      mode: form.mode,
      keyPath,
      passphrase: form.mode === "new" ? passphrase : "",
      configFile,
    };
    setSaving(true);
    try {
      const res = await ssh.add(req);
      patchHost(res.host);
      openAddKeyDialog(res.host.alias, res.publicKey);
      void loadSsh(false);
    } catch (err) {
      setSaving(false);
      const msg = errMsg(err);
      const mapped = addBackendError(msg, form);
      if (mapped) setServerErr(mapped);
      else toast.error(t("addFailed", { error: msg }));
    }
  };

  const err = (field: AddField) => {
    const text = errorOf(field);
    return text ? <span className="ssh-err" role="alert">{text}</span> : null;
  };

  const presets = suggestedAliases(report);

  return (
    <Modal title={t("addTitle")} onClose={close} width={560}>
      <form
        className="ssh-dialog"
        onSubmit={(e) => void submit(e)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && isImeKey(e)) e.preventDefault(); // Enter commits the IME candidate
        }}
      >
        <div className="ssh-form">
          <label className="ssh-label" htmlFor="ssh-add-host">{t("fieldHost")}</label>
          <div className="ssh-ctl">
            <input
              id="ssh-add-host"
              className="input"
              value={alias}
              placeholder="github-work"
              spellCheck={false}
              autoComplete="off"
              ref={hostInput}
              maxLength={64}
              onChange={(e) => {
                setAlias(e.target.value);
                edited("alias");
              }}
            />
            {presets.length > 0 && (
              <div className="ssh-presets">
                <span className="ssh-hint">{t("hostHint")}</span>
                {presets.map((p) => (
                  <button
                    key={p}
                    type="button"
                    className="ssh-preset-chip"
                    onClick={() => {
                      setAlias(p);
                      edited("alias");
                    }}
                  >
                    {p}
                  </button>
                ))}
              </div>
            )}
            {err("alias")}
          </div>

          <span className="ssh-label">{t("fieldKey")}</span>
          <div className="ssh-ctl">
            <div className="ssh-inline" role="radiogroup" aria-label={t("fieldKey")}>
              <label className="ssh-radio">
                <input type="radio" name="ssh-add-mode" checked={form.mode === "new"} onChange={() => setMode("new")} />
                {t("keyNew")}
              </label>
              <label className="ssh-radio">
                <input type="radio" name="ssh-add-mode" checked={form.mode === "existing"} disabled={!spare.length} onChange={() => setMode("existing")} />
                {t("keyExisting")}
              </label>
              {spare.length > 0 && (
                <select
                  className="set-select"
                  aria-label={t("keyExisting")}
                  value={existingKey}
                  disabled={form.mode !== "existing"}
                  onChange={(e) => setExistingDraft(e.target.value)}
                >
                  {spare.map((k) => (
                    <option key={k} value={k}>{tildify(k, home)}</option>
                  ))}
                </select>
              )}
            </div>
          </div>

          {form.mode === "new" && (
            <>
              <label className="ssh-label" htmlFor="ssh-add-dir">{t("fieldDir")}</label>
              <div className="ssh-ctl">
                <div className="ssh-inline">
                  <input
                    id="ssh-add-dir"
                    className="input"
                    value={dir}
                    spellCheck={false}
                    autoComplete="off"
                    onChange={(e) => {
                      setDir(e.target.value);
                      edited("dir");
                    }}
                  />
                  <button type="button" className="btn btn-sm" onClick={() => void chooseDir()}>{t("choose")}</button>
                </div>
                {err("dir")}
              </div>

              <label className="ssh-label" htmlFor="ssh-add-file">{t("fieldFile")}</label>
              <div className="ssh-ctl">
                <input
                  id="ssh-add-file"
                  className="input"
                  value={form.file}
                  spellCheck={false}
                  autoComplete="off"
                  maxLength={64}
                  onChange={(e) => {
                    setFileDraft(e.target.value);
                    edited("file");
                  }}
                />
                {err("file")}
              </div>

              <label className="ssh-label" htmlFor="ssh-add-pass">{t("fieldPassphrase")}</label>
              <div className="ssh-ctl">
                <input
                  id="ssh-add-pass"
                  className="input"
                  type="password"
                  value={passphrase}
                  placeholder={t("passphraseHint")}
                  autoComplete="new-password"
                  onChange={(e) => setPassphrase(e.target.value)}
                />
              </div>
            </>
          )}

          <label className="ssh-label" htmlFor="ssh-add-config">{t("fieldConfig")}</label>
          <div className="ssh-ctl">
            <select id="ssh-add-config" className="set-select" value={configFile} disabled={!configFiles.length} onChange={(e) => setConfigDraft(e.target.value)}>
              {configFiles.map((f) => (
                <option key={f} value={f}>{tildify(f, home)}</option>
              ))}
            </select>
          </div>
        </div>

        <pre className="ssh-preview" aria-label={tildify(configFile, home)}>
          {appendPreview(form.alias.trim(), keyPath).map((line, i) => (
            <span key={i}>{line}</span>
          ))}
        </pre>

        <div className="dialog-buttons">
          <button type="button" className="btn" onClick={close} disabled={saving}>{t("cancel")}</button>
          <button type="submit" className="btn btn-primary" disabled={saving || invalid}>
            {(saving || (!report && loading)) && <LoaderCircle size={14} className="spin" aria-hidden />}
            {!report && loading ? t("probing") : t(form.mode === "new" ? "submitNew" : "submitExisting")}
          </button>
        </div>
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------- 登录 GitHub 并完成 SSH 认证
function AddKeyDialog({ alias, publicKey }: { alias: string; publicKey?: string }) {
  const t = useT(m);
  const report = useSsh((s) => s.report);
  const hostEntry = report?.hosts.find((h) => h.alias === alias) ?? null;
  const [key, setKey] = useState<string | null>(publicKey ?? null);
  const [keyErr, setKeyErr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [result, setResult] = useState<SshHost | null>(null);
  const [openedGithub, setOpenedGithub] = useState(false);
  const copyTimer = useRef<number | undefined>(undefined);
  const busyRef = useRef(false);

  useEffect(() => {
    if (publicKey) return;
    let live = true;
    ssh
      .publicKey(alias)
      .then((k) => live && setKey(k.trim()))
      .catch((e) => live && setKeyErr(errMsg(e)));
    return () => {
      live = false;
    };
  }, [alias, publicKey]);
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);

  const copyKey = async () => {
    if (!key) return false;
    try {
      await navigator.clipboard?.writeText(key);
      setCopied(true);
      window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(false), 1800);
      return true;
    } catch (e) {
      toast.error(errMsg(e));
      return false;
    }
  };

  const runProbe = async (call: (a: string) => Promise<SshHost>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setVerifying(true);
    try {
      const h = await call(alias);
      patchHost(h);
      setResult(h);
      if (h.status === "ok") void loadSsh(true);
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      busyRef.current = false;
      setVerifying(false);
    }
  };

  const verify = () => runProbe(ssh.verify);

  const other = result?.status === "ok" ? otherAccountLogin(report, alias, result.login) : null;
  const good = result?.status === "ok" && !other;

  // Auto-verify when switching back from the browser after opening GitHub.
  useEffect(() => {
    if (!openedGithub || good) return;
    const onFocus = () => {
      if (!busyRef.current) void runProbe(ssh.verify);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [openedGithub, good, alias]);

  const copyAndAdd = async () => {
    await copyKey();
    setOpenedGithub(true);
    openGithub("sshNew");
  };

  const signInBrowser = () => {
    setOpenedGithub(true);
    openGithub("login");
  };

  const effectiveResult = result ?? (hostEntry && hostEntry.status !== "denied" && hostEntry.status !== "ok" ? hostEntry : null);
  const fixAction = effectiveResult ? hostAction({ status: effectiveResult.status, source: effectiveResult.source ?? hostEntry?.source ?? null, port: effectiveResult.port }) : null;

  return (
    <Modal title={t("addKeyTitle")} onClose={closeSshDialog} width={560}>
      <div className="ssh-dialog">
        <div className="ssh-steps">
          <div className="ssh-step-row">
            <span>{t("stepSignIn")}</span>
            <button type="button" className="btn btn-sm" onClick={signInBrowser}>{t("openGithubLogin")}</button>
          </div>
          <div className="ssh-step-row">
            <span>{t("stepAddKey")}</span>
          </div>
        </div>

        <div className="ssh-key">
          {keyErr ? (
            <div className="ssh-msg error" role="alert">{t("keyLoadFailed", { error: keyErr })}</div>
          ) : key ? (
            <code title={key}>{key}</code>
          ) : (
            <div className="ssh-msg" role="status">
              <LoaderCircle size={14} className="spin" aria-hidden />
            </div>
          )}
          <button className="btn btn-sm" disabled={!key} onClick={() => void copyKey()}>
            {copied && <Check size={14} aria-hidden />}
            {t(copied ? "copied" : "copy")}
          </button>
        </div>

        <div className="ssh-actions">
          <button className="btn btn-sm btn-primary" disabled={!key} onClick={() => void copyAndAdd()}>{t("copyAndOpenGithub")}</button>
          <button className="btn btn-sm" disabled={verifying} aria-busy={verifying} onClick={() => void verify()}>
            {verifying && <LoaderCircle size={14} className="spin" aria-hidden />}
            {t("verify")}
          </button>
          <span className="ssh-hint">{t("stepVerify")}</span>
        </div>

        {effectiveResult && (
          effectiveResult.status === "ok" ? (
            other ? (
              <div className="ssh-result bad" role="alert">
                <X size={15} aria-hidden />
                <span>{t("verifiedOther", { alias, login: effectiveResult.login ?? "" })}</span>
                <button className="btn btn-sm" onClick={() => openGithub("sshKeys")}>{t("goDelete")}</button>
              </div>
            ) : (
              <div className="ssh-result ok" role="status">
                <Check size={15} aria-hidden />
                <span>{t("verifiedOk", { alias, login: effectiveResult.login ?? "" })}</span>
              </div>
            )
          ) : (
            <div className={`ssh-result ${effectiveResult.status === "denied" ? "muted" : "bad"}`} role="status">
              <span>{statusText(effectiveResult)}</span>
              {fixAction === "trustHost" && (
                <button className="btn btn-sm btn-primary" disabled={verifying} onClick={() => void runProbe(ssh.trustGithubHost)}>
                  {verifying && <LoaderCircle size={14} className="spin" aria-hidden />}
                  {t("actionTrustHost")}
                </button>
              )}
              {fixAction === "fixPerms" && (
                <button className="btn btn-sm" disabled={verifying} onClick={() => void runProbe(ssh.fixKeyPermissions)}>
                  {t("actionFixPerms")}
                </button>
              )}
              {fixAction === "port443" && (
                <button className="btn btn-sm" disabled={verifying} onClick={() => void runProbe(ssh.usePort443)}>
                  {t("actionPort443")}
                </button>
              )}
              {fixAction === "fingerprints" && (
                <button className="btn btn-sm" onClick={() => openGithub("fingerprints")}>
                  {t("actionFingerprints")}
                </button>
              )}
            </div>
          )
        )}

        <div className="dialog-buttons">
          <button className={good ? "btn btn-primary" : "btn"} onClick={closeSshDialog}>{t(good ? "done" : "later")}</button>
        </div>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- <owner/repo> · 推送被拒绝
function SwitchHostDialog({ req }: { req: SwitchHostRequest }) {
  const t = useT(m);
  const { remote, refusal, resolve } = req;
  const { report, loading } = useSsh(useShallow((s) => ({ report: s.report, loading: s.loading })));
  useEffect(() => {
    ensureSsh();
  }, []);

  const hosts = report?.hosts ?? [];
  const current = hosts.find((h) => h.alias === remote.host && h.status === "ok");
  const candidates = switchCandidates(hosts, refusal ? remote.host ?? "" : "");
  const [picked, setPicked] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const chosen = picked ?? (refusal ? suggestHost(hosts, remote.owner, remote.host ?? "") : current?.alias ?? suggestHost(hosts, remote.owner, "") ?? (candidates.length === 1 ? candidates[0].alias : undefined));
  const change = candidates.find((h) => h.alias === chosen && h.alias !== remote.host);
  const login = refusal?.login ?? current?.login;
  const host = remote.host ?? "HTTPS";
  const detail = refusal
    ? login ? t("noWriteAccess", { host, login }) : t("hostRefused", { host, reason: refusal.kind === "notFound" ? t("reasonNotFound") : t("statusDenied") })
    : t("currentConnection", { account: current?.login ? `@${current.login} (${host})` : host });
  const save = async () => {
    if (!change || checking) return;
    setChecking(true);
    try {
      const verified = await ssh.verify(change.alias);
      patchHost(verified);
      if (verified.status !== "ok" || verified.login !== change.login) {
        toast.error(t("identityChanged"));
        setPicked(null);
        return;
      }
      resolve(change.alias);
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setChecking(false);
    }
  };

  return (
    <Modal title={refusal ? t("pushRefusedTitle", { repo: `${remote.owner}/${remote.repo}` }) : t("pushAccount")} onClose={() => { if (!checking) resolve(null); }} width={540}>
      <div className="ssh-dialog">
        <div>
          <div className="ssh-remote">
            <b>{remote.name}</b>
            <code>{remote.url}</code>
          </div>
          <div className={refusal ? "ssh-refused" : "ssh-hint"}>{detail}</div>
        </div>

        {!report && loading ? (
          <div className="ssh-msg" role="status">
            <LoaderCircle size={14} className="spin" aria-hidden />
            {t("probing")}
          </div>
        ) : candidates.length === 0 ? (
          <div>
            <button className="btn btn-sm" onClick={openAddDialog}>{t("addConnection")}</button>
          </div>
        ) : (
          <div className="dialog-choices" role="radiogroup">
            {candidates.map((h) => (
              <label key={h.alias} className={`dialog-choice${chosen === h.alias ? " active" : ""}`}>
                <input type="radio" name="ssh-switch-host" disabled={checking} checked={chosen === h.alias} onChange={() => setPicked(h.alias)} />
                <div className="ssh-choice-main">
                  <code>{h.alias}</code>
                  <span>@{h.login}</span>
                </div>
              </label>
            ))}
          </div>
        )}

        {change && (
          <div className="ssh-urls">
            <span>{t("urlOld")}</span>
            <code className="ssh-url-old">{remote.url}</code>
            <span>{t("urlNew")}</span>
            <code className="ssh-url-new">{newRemoteUrl(remote.url, change.alias, remote.owner, remote.repo)}</code>
          </div>
        )}

        <div className="dialog-buttons">
          <button className="btn" disabled={checking} onClick={() => resolve(null)}>{t("cancel")}</button>
          {change && (
            <button className="btn btn-primary" disabled={checking} onClick={() => void save()}>{t(refusal ? "switchAndPush" : "saveAccount")}</button>
          )}
        </div>
      </div>
    </Modal>
  );
}
