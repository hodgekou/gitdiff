// View helpers for GitHub accounts / per-repo account binding (pure: no React / Tauri, unit-tested).
import type { BindRequest, GithubAccount, ProbeStatus, RepoBinding, SshProbe } from "../api/accounts";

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
  if (b === null) return { kind: "unbound", label: "未绑定账号", title: "此仓库未绑定 GitHub 账号\n点击绑定，提交时会校验作者邮箱" };
  const who = `@${b.login}`;
  const ident = identityLine(b.userName, b.userEmail);
  if (b.ok) return { kind: "ok", label: who, title: `已绑定 ${who}（SSH 别名 ${b.alias}）\n提交身份：${ident}` };
  const problems = b.problems.length ? b.problems.map((p) => `• ${p}`).join("\n") : "• 提交身份与绑定账号不一致";
  return { kind: "bad", label: who, title: `绑定 ${who} 的配置有问题：\n${problems}\n当前提交身份：${ident}\n点击修正` };
}

/** "Name <email>" with placeholders for missing parts. */
export function identityLine(name: string | null | undefined, email: string | null | undefined): string {
  return `${name?.trim() || "（未设置姓名）"} <${email?.trim() || "未设置邮箱"}>`;
}

// ---------------------------------------------------------------- probes
const PROBE: Record<ProbeStatus, { label: string; tone: Tone }> = {
  ok: { label: "已连接", tone: "ok" },
  denied: { label: "认证被拒绝", tone: "danger" },
  hostkey: { label: "主机密钥未确认", tone: "warn" },
  unreachable: { label: "无法连接", tone: "warn" },
  error: { label: "出错", tone: "danger" },
};

/** Label + tone of a probe status (unknown statuses from a newer backend count as errors). */
export function probeView(status: string): { label: string; tone: Tone } {
  return (PROBE as Record<string, { label: string; tone: Tone }>)[status] ?? PROBE.error;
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

/** Commit email default for the bind form: the noreply address when known, else empty (+ hint). */
export function suggestedEmail(noreply: string | null): { email: string; hint: string } {
  if (noreply) return { email: noreply, hint: "建议使用 noreply 邮箱，避免公开真实邮箱" };
  return { email: "", hint: "无法获取 noreply 邮箱（网络或 GitHub API 不可用），请手动填写。建议使用 noreply 邮箱，避免公开真实邮箱" };
}

/** Validation error of the bind form, or null. */
export function validateBind(req: Partial<BindRequest>): string | null {
  const name = req.name?.trim() ?? "";
  const email = req.email?.trim() ?? "";
  if (!req.login) return "请选择账号";
  if (!req.alias) return "请选择 SSH 别名";
  if (!name) return "请填写提交姓名";
  if (name.length > 200 || /[<>\r\n]/.test(name)) return "提交姓名不能包含 < > 或换行";
  if (!email) return "请填写提交邮箱";
  if (email.length > 254 || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) return "提交邮箱格式不正确";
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
