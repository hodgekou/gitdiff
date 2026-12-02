// View helpers for GitHub accounts / per-repo account binding (pure: no React / Tauri, unit-tested).
import type { AccountsReport, ApplyResult, ApplyStatus, BindRequest, GithubAccount, ProbeStatus, RepoBinding, SshProbe } from "../api/accounts";
import { m } from "../i18n/locales/lib.ts";

export type Tone = "ok" | "warn" | "danger" | "muted";

// ---------------------------------------------------------------- toolbar badge
export interface BadgeState {
  /** hidden: binding not loaded yet / backend unavailable */
  kind: "hidden" | "unbound" | "ok" | "bad";
  label: string;
  /** tooltip */
  title: string;
}

/** Toolbar badge for a repo's binding (`undefined` = not loaded, `null` = unbound). */
export function badgeState(b: RepoBinding | null | undefined): BadgeState {
  if (b === undefined) return { kind: "hidden", label: "", title: "" };
  if (b === null) return { kind: "unbound", label: m.t("badgeUnbound"), title: m.t("badgeUnboundTitle") };
  const who = `@${b.login}`;
  const ident = identityLine(b.userName, b.userEmail);
  if (b.ok) return { kind: "ok", label: who, title: m.t("badgeOkTitle", { who, alias: b.alias, identity: ident }) };
  const problems = b.problems.length ? b.problems.map((p) => `• ${p}`).join("\n") : `• ${m.t("badgeMismatch")}`;
  return { kind: "bad", label: who, title: m.t("badgeBadTitle", { who, problems, identity: ident }) };
}

/**
 * Number of distinct SSH identities to choose from: each configured alias counts, but the plain
 * `github.com` host (which the backend always probes) does not add a choice when the same login
 * already has a configured alias, since it is usually the same default key.
 */
function identityChoices(account: GithubAccount): number {
  const configured = account.aliases.filter((a) => a.toLowerCase() !== "github.com").length;
  return Math.max(1, configured);
}

/** Binding only matters when there is a choice: two or more detected accounts / configured aliases. */
export const hasMultipleAccounts = (report: AccountsReport | null | undefined) =>
  (report?.accounts.reduce((n, a) => n + identityChoices(a), 0) ?? 0) >= 2;

/**
 * Whether the toolbar shows the account badge. A bound repo always does (so a mismatch stays visible
 * and it can be unbound); an unbound one only when the user has several accounts or set a default one.
 */
export function badgeVisible(b: RepoBinding | null | undefined, report: AccountsReport | null | undefined, hasDefault: boolean): boolean {
  if (b === undefined) return false;
  return b !== null || hasDefault || hasMultipleAccounts(report);
}

/** "Name <email>" with placeholders for missing parts. */
export function identityLine(name: string | null | undefined, email: string | null | undefined): string {
  return `${name?.trim() || m.t("noName")} <${email?.trim() || m.t("noEmail")}>`;
}

// ---------------------------------------------------------------- probes
type LibKey = Parameters<typeof m.t>[0];
const PROBE: Record<ProbeStatus, { key: LibKey; tone: Tone }> = {
  ok: { key: "probeOk", tone: "ok" },
  denied: { key: "probeDenied", tone: "danger" },
  hostkey: { key: "probeHostkey", tone: "warn" },
  unreachable: { key: "probeUnreachable", tone: "warn" },
  error: { key: "probeError", tone: "danger" },
};

/** Label (current locale) + tone of a probe status (unknown statuses from a newer backend count as errors). */
export function probeView(status: string): { label: string; tone: Tone } {
  const p = (PROBE as Record<string, { key: LibKey; tone: Tone }>)[status] ?? PROBE.error;
  return { label: m.t(p.key), tone: p.tone };
}

/** Last path component (either separator); identity files are shown by file name only. */
export function fileBase(p: string): string {
  const parts = p.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

/** Unique identity-file names, in order. */
export function identityNames(paths: readonly string[]): string[] {
  const out: string[] = [];
  for (const p of paths) {
    const b = fileBase(p);
    if (b && !out.includes(b)) out.push(b);
  }
  return out;
}

/** Probes that did not authenticate (shown separately: aliases needing attention). */
export function failedProbes(probes: readonly SshProbe[]): SshProbe[] {
  return probes.filter((p) => p.status !== "ok");
}

// ---------------------------------------------------------------- matching
/** GitHub logins are case-insensitive. */
export const sameLogin = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();

export function findAccount(accounts: readonly GithubAccount[], login: string | null | undefined): GithubAccount | null {
  return accounts.find((a) => sameLogin(a.login, login)) ?? null;
}

/** GitHub login syntax (1–39 chars, alphanumerics and single inner hyphens). */
export function isValidLogin(login: string): boolean {
  return /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/.test(login);
}

// ---------------------------------------------------------------- bind form
export const isNoreplyEmail = (email: string) => /@users\.noreply\.github\.com$/i.test(email.trim());

/** Only reuse GitHub privacy addresses whose local part identifies this login. */
export function accountNoreply(login: string, email?: string | null): string | null {
  if (!isValidLogin(login) || !email || email.length > 254) return null;
  const match = /^[1-9][0-9]*\+([a-z0-9-]+)@users\.noreply\.github\.com$/i.exec(email);
  return match && sameLogin(match[1], login) ? email : null;
}

/** Commit email default for the bind form: the noreply address when known, else empty (+ hint). */
export function suggestedEmail(noreply: string | null): { email: string; hint: string } {
  if (noreply) return { email: noreply, hint: m.t("noreplyHint") };
  return { email: "", hint: m.t("noreplyUnavailable") };
}

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** Same rule as the backend's `validate_email` (accounts.rs): what passes here is never refused there. */
function validEmail(email: string): boolean {
  if (!email || email.length > 254 || email.startsWith("-") || CONTROL.test(email) || /[\s<>,;]/.test(email)) return false;
  const at = email.indexOf("@");
  if (at <= 0) return false;
  const domain = email.slice(at + 1);
  return domain.includes(".") && !domain.includes("@") && !/^[.-]/.test(domain) && !domain.endsWith(".") && !domain.includes("..");
}

/**
 * Validation error of the bind form, or null. Mirrors the backend's `validate_name` / `validate_email`:
 * a default account saved from this form must be one the backend accepts when it is applied later.
 */
export function validateBind(req: Partial<BindRequest>): string | null {
  const name = req.name?.trim() ?? "";
  const email = req.email?.trim() ?? "";
  if (!req.login) return m.t("bindNoAccount");
  if (!req.alias) return m.t("bindNoAlias");
  if (!name) return m.t("bindNoName");
  if ([...name].length > 200 || name.startsWith("-") || CONTROL.test(name) || /[<>]/.test(name)) return m.t("bindBadName");
  if (!email) return m.t("bindNoEmail");
  if (!validEmail(email)) return m.t("bindBadEmail");
  return null;
}

/** Bind request that restores the binding's expected identity ("修正身份"), or null if it can't. */
export function fixRequest(b: RepoBinding | null | undefined): BindRequest | null {
  if (!b || !b.login || !b.alias || !b.expectedEmail) return null;
  return { login: b.login, alias: b.alias, name: b.userName?.trim() || b.login, email: b.expectedEmail };
}

/** The detail of an ACCOUNT_MISMATCH commit error (text after `prefix`), or null for any other error. */
export function mismatchDetail(message: string, prefix: string): string | null {
  const m = message.trimStart();
  return m.startsWith(prefix) ? m.slice(prefix.length).trim() : null;
}

// ---------------------------------------------------------------- suggestion
/** Whether to offer binding an unbound repo to the suggested login. */
export function shouldSuggest(binding: RepoBinding | null | undefined, login: string | null | undefined, root: string, dismissed: readonly string[]): boolean {
  return binding === null && !!login && !dismissed.includes(root);
}

// ---------------------------------------------------------------- default account
export type ApplyCounts = Record<ApplyStatus, number>;

/** How many repositories ended in each state (unknown statuses from a newer backend count as errors). */
export function countApply(results: readonly ApplyResult[]): ApplyCounts {
  const c: ApplyCounts = { applied: 0, bound: 0, no_github: 0, other_owner: 0, own_identity: 0, undetected: 0, error: 0 };
  for (const r of results) c[r.status in c ? r.status : "error"]++;
  return c;
}

/**
 * One line per non-empty outcome of "apply the default account to all repositories" (+ the first error).
 * `excluded`: repos left out because the user unbound them by hand.
 */
export function applySummary(results: readonly ApplyResult[], login: string, excluded = 0): string {
  const c = countApply(results);
  const lines = [m.t("applyApplied", { n: c.applied, login })];
  if (c.bound) lines.push(m.t("applyBound", { n: c.bound }));
  if (excluded) lines.push(m.t("applyExcluded", { n: excluded }));
  if (c.own_identity) lines.push(m.t("applyOwnIdentity", { n: c.own_identity }));
  if (c.other_owner) lines.push(m.t("applyOtherOwner", { n: c.other_owner }));
  if (c.undetected) lines.push(m.t("applyUndetected", { n: c.undetected }));
  if (c.no_github) lines.push(m.t("applyNoGithub", { n: c.no_github }));
  if (c.error) {
    lines.push(m.t("applyError", { n: c.error }));
    const first = results.find((r) => !(r.status in c) || r.status === "error");
    if (first?.detail) lines.push(`${first.repo}: ${first.detail}`);
  }
  return lines.join("\n");
}

/** Paths for a confirmation message: the first `max`, one per line, then "… and N more". */
export function listPaths(paths: readonly string[], max = 12): string {
  const shown = paths.slice(0, max).map((p) => `• ${p}`);
  if (paths.length > max) shown.push(m.t("applyMore", { n: paths.length - max }));
  return shown.join("\n");
}

/** Whether `alias` authenticated as `login` in the last detection (what applying a default account needs). */
export function aliasConfirmed(accounts: readonly GithubAccount[] | undefined, login: string, alias: string): boolean {
  return !!findAccount(accounts ?? [], login)?.aliases.includes(alias);
}

/** The backend groups aliases by authenticated login. The UI offers one identity per SSH alias. */
export function sshAccounts(report: AccountsReport | null) {
  const probes = new Map(report?.probes.map((p) => [p.alias, p]));
  return report?.accounts.flatMap(({ login, aliases }) =>
    aliases.map((alias) => ({ login, alias, identityFiles: probes.get(alias)?.identityFiles ?? [] })),
  ) ?? [];
}

export function profileKey(account: Pick<BindRequest, "login" | "alias">): string {
  return [account.login, account.alias].join(":").toLowerCase();
}
