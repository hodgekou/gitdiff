const pad = (n: number) => String(n).padStart(2, "0");

/** 2026-11-27 16:12 */
export function formatDate(unix: number): string {
  const d = new Date(unix * 1000);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 3 分钟前 / 2 天前 / falls back to date */
export function relativeTime(unix: number): string {
  const s = Math.floor(Date.now() / 1000 - unix);
  if (s < 60) return "刚刚";
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)} 天前`;
  return formatDate(unix).slice(0, 10);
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

/** Compact table date: "11-27 14:40" this year, "2025-11-27" otherwise. */
export function compactDate(unix: number): string {
  const d = new Date(unix * 1000);
  if (d.getFullYear() === new Date().getFullYear()) {
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
