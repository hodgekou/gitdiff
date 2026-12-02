// View helpers for SSH connections (pure: no React / Tauri calls, unit-tested).
// The contract with the backend is src/api/ssh.ts; hostBlock mirrors the text `ssh.add` appends.
import { ALIAS_RE, FILE_RE, RESERVED_NAMES, type RepoRemote, type SshHost, type SshReport } from "../api/ssh.ts";
import { m } from "../i18n/locales/ssh.ts";

// ---------------------------------------------------------------- Host block
/** The Host block `ssh.add` appends (keyPath exactly as given: "~/" is kept), ending with a newline. */
export function hostBlock(alias: string, keyPath: string): string {
  return `Host ${alias}\n  HostName github.com\n  User git\n  IdentityFile ${keyPath}\n  IdentitiesOnly yes\n`;
}

/**
 * Lines appended to a config file: the Host block, preceded by one empty line when the file (`existing`,
 * if known) is not empty and does not already end with an empty line.
 */
export function appendPreview(alias: string, keyPath: string, existing?: string | null): string[] {
  const lines = hostBlock(alias, keyPath).replace(/\n$/, "").split("\n");
  const needsGap = !!existing && !/(^|\n)[ \t]*\n$/.test(existing);
  return needsGap ? ["", ...lines] : lines;
}

// ---------------------------------------------------------------- paths
const SEP = /[\\/]/;

/** `path` with the home directory collapsed to "~" ("~/…"); other paths unchanged. */
export function tildify(path: string, home: string | null | undefined): string {
  if (!home || !path) return path;
  const h = home.replace(/[\\/]+$/, "");
  if (!h) return path;
  if (path === h) return "~";
  if (path.startsWith(h) && SEP.test(path[h.length] ?? "")) return `~/${path.slice(h.length + 1).replace(/\\/g, "/")}`;
  return path;
}

/** Default key file name for a Host alias. */
export function defaultKeyName(alias: string): string {
  const a = alias.trim();
  return a ? `id_ed25519_${a}` : "id_ed25519";
}

/** Folder + file name as one key path ("~/.ssh" + "id" → "~/.ssh/id"). */
export function joinKeyPath(dir: string, file: string): string {
  const d = dir.trim();
  const f = file.trim();
  if (/^[\\/]+$/.test(d)) return `${d[0]}${f}`; // the root folder
  const base = d.replace(/[\\/]+$/, "");
  const sep = base.includes("\\") && !base.includes("/") ? "\\" : "/";
  return `${base}${sep}${f}`;
}

/** Absolute on macOS / Linux (/…) or Windows (C:\…, C:/…, \\server\…). */
const isAbsolute = (p: string) => p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p) || /^\\\\[^\\]/.test(p);

// ---------------------------------------------------------------- add form
export type AddField = "alias" | "dir" | "file" | "key";
export type AddErrorKey =
  | "errRequired"
  | "errChars"
  | "errGithub"
  | "errExistsAt"
  | "errExists"
  | "errAbsolute"
  | "errDotDot"
  | "errPathChars"
  | "errPub"
  | "errReserved"
  | "errFileExists";
export interface AddError {
  key: AddErrorKey;
  /** errExistsAt: where the Host line is ("~/…") */
  file?: string;
  line?: number;
}
export type AddErrors = Partial<Record<AddField, AddError>>;

export interface AddForm {
  alias: string;
  mode: "new" | "existing";
  /** "new": folder and file name of the key to generate */
  dir: string;
  file: string;
  /** "existing": one of report.spareKeys */
  existingKey: string;
}

const lower = (s: string) => s.toLowerCase();

function aliasError(alias: string, report: SshReport | null): AddError | null {
  const a = alias.trim();
  if (!a) return { key: "errRequired" };
  if (!ALIAS_RE.test(a)) return { key: "errChars" };
  if (lower(a) === "github.com") return { key: "errGithub" };
  const host = report?.hosts.find((h) => lower(h.alias) === lower(a) && h.source);
  if (host?.source) return { key: "errExistsAt", file: tildify(host.source.file, report?.home), line: host.source.line };
  if (report?.takenAliases.some((t) => lower(t) === lower(a))) return { key: "errExists" };
  return null;
}

function dirError(dir: string): AddError | null {
  const d = dir.trim();
  if (!d) return { key: "errRequired" };
  if (!(d === "~" || d.startsWith("~/") || isAbsolute(d))) return { key: "errAbsolute" };
  if (d.split(SEP).includes("..")) return { key: "errDotDot" };
  // written unquoted after IdentityFile: ssh_config would split or expand these (the backend refuses them too)
  if (/[\s"'#%$]/.test(d)) return { key: "errPathChars" };
  return null;
}

function fileError(file: string): AddError | null {
  const f = file.trim();
  if (!f) return { key: "errRequired" };
  if (/\.pub$/i.test(f)) return { key: "errPub" };
  if (!FILE_RE.test(f)) return { key: "errChars" };
  if (RESERVED_NAMES.includes(lower(f))) return { key: "errReserved" };
  return null;
}

/** Per-field errors of the add form (empty object = valid). */
export function validateAdd(form: AddForm, report: SshReport | null): AddErrors {
  const out: AddErrors = {};
  const a = aliasError(form.alias, report);
  if (a) out.alias = a;
  if (form.mode === "new") {
    const d = dirError(form.dir);
    if (d) out.dir = d;
    const f = fileError(form.file);
    if (f) out.file = f;
  } else if (!form.existingKey || !(report?.spareKeys ?? []).includes(form.existingKey)) {
    out.key = { key: "errRequired" };
  }
  return out;
}

/** The key path sent to `ssh.add` (and shown in the preview). */
export const addKeyPath = (form: AddForm) => (form.mode === "new" ? joinKeyPath(form.dir, form.file) : form.existingKey);

/** Localized text of a form error. */
export function addErrorText(e: AddError): string {
  return m.t(e.key, e.key === "errExistsAt" ? { file: e.file ?? "", line: e.line ?? 0 } : undefined);
}

/**
 * Which field a backend refusal of `ssh.add` belongs to, from its "<CODE>: <text>" prefix (see ADD_ERRORS in
 * api/ssh.ts). null = not tied to a field: show it as a toast.
 */
export function addBackendError(message: string, form: AddForm): { field: AddField; error: AddError } | null {
  const code = /^([A-Z_]+):/.exec(message)?.[1];
  switch (code) {
    case "ALIAS_TAKEN":
      return { field: "alias", error: { key: lower(form.alias.trim()) === "github.com" ? "errGithub" : "errExists" } };
    case "ALIAS_INVALID":
      return { field: "alias", error: { key: "errChars" } };
    case "KEY_EXISTS":
      return { field: form.mode === "new" ? "file" : "key", error: { key: "errFileExists" } };
    default:
      return null;
  }
}

// ---------------------------------------------------------------- host status
/** Short localized text of a non-ok host status (the backend message for unreachable / error). */
export function statusText(h: Pick<SshHost, "status" | "message" | "port">): string {
  switch (h.status) {
    case "ok":
      return "";
    case "denied":
      return m.t("statusDenied");
    case "badPerms":
      return m.t("statusBadPerms");
    case "hostkey":
      return m.t("statusHostkey");
    case "timeout":
      return m.t("statusTimeout", { port: h.port || 22 });
    case "unreachable":
      return h.message?.trim() || m.t("statusUnreachable");
    default:
      return h.message?.trim() || m.t("statusError");
  }
}

export type HostAction = "addKey" | "fixPerms" | "port443" | "fingerprints";

/** The one fix offered on a host row, by status (none for ok hosts). */
export function hostAction(h: Pick<SshHost, "status" | "source" | "port">): HostAction | null {
  switch (h.status) {
    case "denied":
      return "addKey";
    case "badPerms":
      return "fixPerms";
    case "timeout":
      return h.source && h.port !== 443 ? "port443" : null;
    case "hostkey":
      return "fingerprints";
    default:
      return null;
  }
}

/** GitHub logins are case-insensitive. */
export const sameLogin = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && lower(a) === lower(b);

/**
 * After verifying `alias` as `login`: the alias of ANOTHER ok host that already authenticates as the same
 * login (the new key went to an account that already had a connection), or null.
 */
export function otherAccountLogin(report: SshReport | null, alias: string, login: string | null | undefined): string | null {
  if (!report || !login) return null;
  return report.hosts.find((h) => h.alias !== alias && h.status === "ok" && sameLogin(h.login, login))?.alias ?? null;
}

/** Replace (by alias) or append a host in the report. */
export function upsertHost(report: SshReport, host: SshHost): SshReport {
  const i = report.hosts.findIndex((h) => h.alias === host.alias);
  const hosts = i < 0 ? [...report.hosts, host] : report.hosts.map((h, k) => (k === i ? host : h));
  const takenAliases = report.takenAliases.includes(host.alias) || host.alias === "github.com" ? report.takenAliases : [...report.takenAliases, host.alias];
  return { ...report, hosts, takenAliases };
}

// ---------------------------------------------------------------- push refused
export interface PushRefusal {
  kind: "denied" | "notFound" | "publickey";
  login?: string;
  owner?: string;
  repo?: string;
}

/**
 * GitHub's SSH refusals in `git push` output: "ERROR: Permission to <owner>/<repo>.git denied to <login>.",
 * "ERROR: Repository not found." and "Permission denied (publickey)". null for anything else.
 */
export function parsePushRefusal(stderr: string): PushRefusal | null {
  const d = /Permission to ([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)? denied to ([A-Za-z0-9-]+)/.exec(stderr);
  if (d) return { kind: "denied", owner: d[1], repo: d[2], login: d[3] };
  if (/ERROR: Repository not found\./.test(stderr)) return { kind: "notFound" };
  if (/Permission denied \(publickey/.test(stderr)) return { kind: "publickey" };
  return null;
}

/** A remote the switch-host dialog can rewrite: SSH to a GitHub host, with owner / repo known. */
export const isGithubSshRemote = (r: RepoRemote | null | undefined): r is RepoRemote & { host: string; owner: string; repo: string } =>
  !!r && r.kind === "ssh" && !!r.host && !!r.owner && !!r.repo;

/** Hosts to switch to: ok hosts other than the current one. */
export function switchCandidates(hosts: readonly SshHost[], currentAlias: string): SshHost[] {
  return hosts.filter((h) => h.status === "ok" && h.alias !== currentAlias);
}

/** Preselected host: the candidate whose login is the repository owner, if any. */
export function suggestHost(hosts: readonly SshHost[], owner: string | null | undefined, currentAlias: string): string | null {
  return switchCandidates(hosts, currentAlias).find((h) => sameLogin(h.login, owner))?.alias ?? null;
}

/** The URL `ssh.setRemoteHost` writes: git@<alias>:<owner>/<repo>, keeping ".git" iff the old URL had it. */
export function newRemoteUrl(url: string, alias: string, owner: string, repo: string): string {
  const git = /\.git\/?$/.test(url.trim()) ? ".git" : "";
  return `git@${alias}:${owner}/${repo.replace(/\.git$/, "")}${git}`;
}
