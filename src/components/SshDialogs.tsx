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
  type PushRefusedReq,
} from "../store/ssh";
import {
  addBackendError,
  addErrorText,
  addKeyPath,
  appendPreview,
  defaultKeyName,
  newRemoteUrl,
  otherAccountLogin,
  statusText,
  suggestHost,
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
  return <PushRefusedDialog req={dialog} />;
}

// ---------------------------------------------------------------- 添加 SSH 连接
function AddDialog() {
  const t = useT(m);
  const report = useSsh((s) => s.report);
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
      void loadSsh(true);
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
            {saving && <LoaderCircle size={14} className="spin" aria-hidden />}
            {t(form.mode === "new" ? "submitNew" : "submitExisting")}
          </button>
        </div>
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------- 添加公钥到 GitHub
function AddKeyDialog({ alias, publicKey }: { alias: string; publicKey?: string }) {
  const t = useT(m);
  const report = useSsh((s) => s.report);
  const [key, setKey] = useState<string | null>(publicKey ?? null);
  const [keyErr, setKeyErr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [result, setResult] = useState<SshHost | null>(null);
  const copyTimer = useRef<number | undefined>(undefined);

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

  const copy = () => {
    if (!key) return;
    navigator.clipboard
      ?.writeText(key)
      .then(() => {
        setCopied(true);
        window.clearTimeout(copyTimer.current);
        copyTimer.current = window.setTimeout(() => setCopied(false), 1500);
      })
      .catch((e) => toast.error(errMsg(e)));
  };

  const verify = async () => {
    setVerifying(true);
    try {
      const h = await ssh.verify(alias);
      patchHost(h);
      setResult(h);
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setVerifying(false);
    }
  };

  const other = result?.status === "ok" ? otherAccountLogin(report, alias, result.login) : null;
  const good = result?.status === "ok" && !other;

  return (
    <Modal title={t("addKeyTitle")} onClose={closeSshDialog} width={540}>
      <div className="ssh-dialog">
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
          <button className="btn btn-sm" disabled={!key} onClick={copy}>
            {copied && <Check size={14} aria-hidden />}
            {t(copied ? "copied" : "copy")}
          </button>
        </div>

        <div className="ssh-actions">
          <button className="btn btn-sm btn-primary" onClick={() => openGithub("sshNew")}>{t("openGithubNew")}</button>
          <button className="btn btn-sm" disabled={verifying} aria-busy={verifying} onClick={() => void verify()}>
            {verifying && <LoaderCircle size={14} className="spin" aria-hidden />}
            {t("verify")}
          </button>
          <span className="ssh-hint">{t("browserAccountHint")}</span>
        </div>

        {result && (
          result.status === "ok" ? (
            other ? (
              <div className="ssh-result bad" role="alert">
                <X size={15} aria-hidden />
                <span>{t("verifiedOther", { alias, login: result.login ?? "" })}</span>
                <button className="btn btn-sm" onClick={() => openGithub("sshKeys")}>{t("goDelete")}</button>
              </div>
            ) : (
              <div className="ssh-result ok" role="status">
                <Check size={15} aria-hidden />
                <span>{t("verifiedOk", { alias, login: result.login ?? "" })}</span>
              </div>
            )
          ) : (
            <div className={`ssh-result ${result.status === "denied" ? "muted" : "bad"}`} role="status">
              <span>{statusText(result)}</span>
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
function PushRefusedDialog({ req }: { req: PushRefusedReq }) {
  const t = useT(m);
  const { remote, refusal, resolve } = req;
  const { report, loading } = useSsh(useShallow((s) => ({ report: s.report, loading: s.loading })));
  useEffect(() => {
    ensureSsh();
  }, []);

  const hosts = report?.hosts ?? [];
  const candidates = switchCandidates(hosts, remote.host);
  const [picked, setPicked] = useState<string | null>(null);
  const chosen = picked && candidates.some((h) => h.alias === picked) ? picked : suggestHost(hosts, remote.owner, remote.host);
  const login = refusal.login ?? hosts.find((h) => h.alias === remote.host && h.status === "ok")?.login ?? null;
  const refused = login
    ? t("noWriteAccess", { host: remote.host, login })
    : t("hostRefused", { host: remote.host, reason: refusal.kind === "notFound" ? t("reasonNotFound") : t("statusDenied") });

  return (
    <Modal title={t("pushRefusedTitle", { repo: `${remote.owner}/${remote.repo}` })} onClose={() => resolve(null)} width={540}>
      <div className="ssh-dialog">
        <div>
          <div className="ssh-remote">
            <b>{remote.name}</b>
            <code>{remote.url}</code>
          </div>
          <div className="ssh-refused">{refused}</div>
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
                <input type="radio" name="ssh-switch-host" checked={chosen === h.alias} onChange={() => setPicked(h.alias)} />
                <div className="ssh-choice-main">
                  <code>{h.alias}</code>
                  <span>@{h.login}</span>
                </div>
              </label>
            ))}
          </div>
        )}

        {chosen && (
          <div className="ssh-urls">
            <span>{t("urlOld")}</span>
            <code className="ssh-url-old">{remote.url}</code>
            <span>{t("urlNew")}</span>
            <code className="ssh-url-new">{newRemoteUrl(remote.url, chosen, remote.owner, remote.repo)}</code>
          </div>
        )}

        <div className="dialog-buttons">
          <button className="btn" onClick={() => resolve(null)}>{t("cancel")}</button>
          <button className="btn btn-primary" disabled={!chosen} onClick={() => chosen && resolve(chosen)}>{t("switchAndPush")}</button>
        </div>
      </div>
    </Modal>
  );
}
