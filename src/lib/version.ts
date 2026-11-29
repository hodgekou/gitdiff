// Version parsing for the git compatibility check.

/** "2.45.1" | "2.39.3 (Apple Git-146)" | "2.44.0.windows.1" -> [2, 45, 1]; null if unparseable. */
export function parseVersion(v: string | null | undefined): [number, number, number] | null {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(v ?? "");
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
}

/** a < b (missing parts count as 0). */
export function versionLess(a: readonly number[], b: readonly number[]): boolean {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x < y;
  }
  return false;
}

/** Oldest git the app is tested with (needs --pathspec-from-file 2.25, config --show-scope 2.26, …). */
export const MIN_GIT: readonly [number, number, number] = [2, 30, 0];

export type GitCheck = { kind: "missing" } | { kind: "old"; version: string } | { kind: "ok" };

export function checkGitVersion(version: string | null | undefined): GitCheck {
  if (!version) return { kind: "missing" };
  const v = parseVersion(version);
  if (!v) return { kind: "ok" }; // unknown format: don't nag
  return versionLess(v, MIN_GIT) ? { kind: "old", version } : { kind: "ok" };
}
