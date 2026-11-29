// Date / time / path formatting. Words and date styles follow the current UI locale (read at call time).
import { getLocale, type Locale } from "../i18n/index.ts";
import { m } from "../i18n/locales/lib.ts";

const pad = (n: number) => String(n).padStart(2, "0");
const hhmm = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** Cached Intl formatters per locale (constructing one is comparatively expensive). */
const dayMonthFmt = new Map<Locale, Intl.DateTimeFormat>();
const dayMonthYearFmt = new Map<Locale, Intl.DateTimeFormat>();
function fmt(cache: Map<Locale, Intl.DateTimeFormat>, locale: Locale, opts: Intl.DateTimeFormatOptions) {
  let f = cache.get(locale);
  if (!f) cache.set(locale, (f = new Intl.DateTimeFormat(locale === "en" ? "en-US" : locale, opts)));
  return f;
}
/** "Nov 27" */
const enMonthDay = (d: Date) => fmt(dayMonthFmt, "en", { month: "short", day: "numeric" }).format(d);
/** "Nov 27, 2025" */
const enMonthDayYear = (d: Date) => fmt(dayMonthYearFmt, "en", { month: "short", day: "numeric", year: "numeric" }).format(d);

/** Full timestamp, ISO-like in every locale (unambiguous, like `git log --date=iso`): 2026-11-27 16:12 */
export function formatDate(unix: number): string {
  const d = new Date(unix * 1000);
  return `${ymd(d)} ${hhmm(d)}`;
}

/** Date only: "2025-11-27" (zh-CN) / "Nov 27, 2025" (en). */
export function formatDay(unix: number): string {
  const d = new Date(unix * 1000);
  return getLocale() === "en" ? enMonthDayYear(d) : ymd(d);
}

/** 刚刚 / 3 分钟前 / 2 天前 — just now / 3 min ago / 2 days ago; older than 30 days: the date. */
export function relativeTime(unix: number): string {
  const s = Math.floor(Date.now() / 1000 - unix);
  if (s < 60) return m.t("justNow");
  if (s < 3600) return m.t("minutesAgo", { n: Math.floor(s / 60) });
  if (s < 86400) return m.t("hoursAgo", { n: Math.floor(s / 3600) });
  if (s < 86400 * 30) {
    const n = Math.floor(s / 86400);
    return m.t(n === 1 ? "dayAgo" : "daysAgo", { n });
  }
  return formatDay(unix);
}

export const shortSha = (sha: string) => sha.slice(0, 7);

/** "internal/server/router.go" -> ["internal/server/", "router.go"] */
export function splitPath(p: string): [string, string] {
  const i = p.lastIndexOf("/");
  return i < 0 ? ["", p] : [p.slice(0, i + 1), p.slice(i + 1)];
}

export function basename(p: string): string {
  const parts = p.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

/**
 * Compact table date. This year: "11-27 14:40" (zh-CN) / "Nov 27 14:40" (en);
 * other years: "2025-11-27" / "Nov 27, 2025".
 */
export function compactDate(unix: number): string {
  const d = new Date(unix * 1000);
  const en = getLocale() === "en";
  if (d.getFullYear() === new Date().getFullYear()) {
    return en ? `${enMonthDay(d)} ${hhmm(d)}` : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hhmm(d)}`;
  }
  return en ? enMonthDayYear(d) : ymd(d);
}
