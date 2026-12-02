// Pure PR file classification, dynamic type analysis, 3-state chip + glob filter engine,
// PR state counting, stale-diff detection, auto-refresh throttling,
// and Global / Per-Project filter config defaults & sanitization (unit-tested).
import type { PrLocalDiff, PrState, PullRequest } from "../api/pr.ts";

export type FileRole = "source" | "test" | "mock" | "generated" | "config" | "docs";

export const FILE_ROLES: readonly FileRole[] = ["source", "test", "mock", "generated", "config", "docs"] as const;
export const CONFIGURABLE_ROLES: readonly Exclude<FileRole, "source">[] = [
  "mock",
  "test",
  "generated",
  "config",
  "docs",
] as const;

export interface PrFilterRules {
  mock: string;
  test: string;
  generated: string;
  config: string;
  docs: string;
}

export interface PrFilterConfig {
  /** Roles excluded by default whenever a PR is opened. */
  excludeRoles: FileRole[];
  /** Extra glob expression applied by default (space/comma separated, `!` to exclude). */
  excludeGlob: string;
  /** Role classification patterns (priority order: mock -> test -> generated -> config -> docs -> source). */
  rules: PrFilterRules;
}

/** 1 = include only, -1 = exclude, absent = neutral. */
export type ChipState = 1 | -1;

export interface PrFilterState {
  role: Partial<Record<FileRole, ChipState>>;
  ext: Partial<Record<string, ChipState>>;
  glob: string;
}

export interface FileClassification {
  role: FileRole;
  ext: string;
}

export interface PrFileSummary {
  roleCounts: Partial<Record<FileRole, number>>;
  /** Sorted descending by count, then alphabetically. */
  extCounts: { ext: string; count: number }[];
}

export const DEFAULT_PR_FILTER_RULES: PrFilterRules = {
  mock: "**/mocks/**, mock_*.go, *_mock.go, *.mock, *.mock.*, **/__mocks__/**",
  test: "*_test.go, test_*.py, *_test.py, *.spec.ts, *.spec.tsx, *.test.ts, *.test.tsx, *.test.js, *.spec.js, **/testdata/**",
  generated: "*.pb.go, wire_gen.go, *_gen.go, *.gen.ts, go.sum, *-lock.json, yarn.lock, pnpm-lock.yaml, Cargo.lock",
  config: "*.yaml, *.yml, *.json, *.toml, *.ini, go.mod, Dockerfile, Makefile",
  docs: "*.md, *.txt, *.rst, LICENSE",
};

export const DEFAULT_PR_FILTER_CONFIG: PrFilterConfig = {
  excludeRoles: [],
  excludeGlob: "",
  rules: { ...DEFAULT_PR_FILTER_RULES },
};

/** Convert a simple glob (`*`, `**`, `?`) into a case-insensitive RegExp. */
export function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "\u0000")
    .replace(/\*\*/g, "\u0001")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, ".")
    .replace(/\u0000/g, "(?:.*/)?")
    .replace(/\u0001/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
}

function splitPatterns(raw: string): string[] {
  return (raw || "")
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function matchSinglePattern(path: string, base: string, pattern: string): boolean {
  const re = globToRegExp(pattern);
  return pattern.includes("/") ? re.test(path) : re.test(base);
}

function matchPatternList(path: string, base: string, raw: string): boolean {
  const pats = splitPatterns(raw);
  return pats.some((p) => matchSinglePattern(path, base, p));
}

export function extractExt(path: string): string {
  const base = path.split("/").pop() ?? path;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return base;
  return base.slice(dot).toLowerCase();
}

export function classifyFile(path: string, rules: PrFilterRules = DEFAULT_PR_FILTER_RULES): FileClassification {
  const normalized = path.replace(/\\/g, "/");
  const base = normalized.split("/").pop() ?? normalized;
  const ext = extractExt(normalized);
  let role: FileRole = "source";
  if (matchPatternList(normalized, base, rules.mock)) role = "mock";
  else if (matchPatternList(normalized, base, rules.test)) role = "test";
  else if (matchPatternList(normalized, base, rules.generated)) role = "generated";
  else if (matchPatternList(normalized, base, rules.config)) role = "config";
  else if (matchPatternList(normalized, base, rules.docs)) role = "docs";
  return { role, ext };
}

export function analyzePrFiles(
  paths: readonly string[],
  rules: PrFilterRules = DEFAULT_PR_FILTER_RULES,
): PrFileSummary {
  const roleCounts: Partial<Record<FileRole, number>> = {};
  const extMap = new Map<string, number>();
  for (const p of paths) {
    const { role, ext } = classifyFile(p, rules);
    roleCounts[role] = (roleCounts[role] ?? 0) + 1;
    extMap.set(ext, (extMap.get(ext) ?? 0) + 1);
  }
  const extCounts = [...extMap.entries()]
    .map(([ext, count]) => ({ ext, count }))
    .sort((a, b) => b.count - a.count || a.ext.localeCompare(b.ext));
  return { roleCounts, extCounts };
}

export function initialFilterState(cfg: PrFilterConfig): PrFilterState {
  const role: Partial<Record<FileRole, ChipState>> = {};
  for (const r of cfg.excludeRoles) role[r] = -1;
  return { role, ext: {}, glob: cfg.excludeGlob };
}

export function isFilterActive(f: PrFilterState): boolean {
  return (
    Object.keys(f.role).length > 0 ||
    Object.keys(f.ext).length > 0 ||
    f.glob.trim().length > 0
  );
}

export function countActiveFilters(f: PrFilterState): number {
  return (
    Object.keys(f.role).length +
    Object.keys(f.ext).length +
    (f.glob.trim() ? 1 : 0)
  );
}

/** Cycle a chip: neutral -> include (1) -> exclude (-1) -> neutral. */
export function cycleChip<K extends string>(
  map: Partial<Record<K, ChipState>>,
  key: K,
): Partial<Record<K, ChipState>> {
  const next = { ...map };
  const cur = next[key];
  if (cur === undefined) next[key] = 1;
  else if (cur === 1) next[key] = -1;
  else delete next[key];
  return next;
}

export function matchesPrFilter(
  path: string,
  f: PrFilterState,
  rules: PrFilterRules = DEFAULT_PR_FILTER_RULES,
): boolean {
  const normalized = path.replace(/\\/g, "/");
  const base = normalized.split("/").pop() ?? normalized;
  const { role, ext } = classifyFile(normalized, rules);

  // Role dimension: exclude wins, then if any include is set, must match one.
  if (f.role[role] === -1) return false;
  const incRoles = (Object.keys(f.role) as FileRole[]).filter((k) => f.role[k] === 1);
  if (incRoles.length > 0 && !incRoles.includes(role)) return false;

  // Extension dimension: same semantics.
  if (f.ext[ext] === -1) return false;
  const incExts = Object.keys(f.ext).filter((k) => f.ext[k] === 1);
  if (incExts.length > 0 && !incExts.includes(ext)) return false;

  // Glob dimension: positive patterns are OR'd, `!` patterns are AND-NOT'd.
  const pats = splitPatterns(f.glob);
  const pos = pats.filter((p) => !p.startsWith("!"));
  const neg = pats.filter((p) => p.startsWith("!")).map((p) => p.slice(1)).filter(Boolean);
  if (pos.length > 0 && !pos.some((p) => matchSinglePattern(normalized, base, p))) return false;
  if (neg.some((p) => matchSinglePattern(normalized, base, p))) return false;
  return true;
}

/** Sanitize a persisted PrFilterConfig (unknown / malformed fields fall back to defaults). */
export function sanitizePrFilterConfig(raw: unknown): PrFilterConfig {
  const isObj = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  if (!isObj(raw)) return clonePrFilterConfig(DEFAULT_PR_FILTER_CONFIG);
  const excludeRoles: FileRole[] = [];
  if (Array.isArray(raw.excludeRoles)) {
    for (const r of raw.excludeRoles) {
      if (typeof r === "string" && (FILE_ROLES as readonly string[]).includes(r) && !excludeRoles.includes(r as FileRole)) {
        excludeRoles.push(r as FileRole);
      }
    }
  }
  const excludeGlob = typeof raw.excludeGlob === "string" ? raw.excludeGlob.slice(0, 1024) : "";
  const rr = isObj(raw.rules) ? raw.rules : {};
  const str = (v: unknown, def: string) => (typeof v === "string" ? v.slice(0, 2048) : def);
  return {
    excludeRoles,
    excludeGlob,
    rules: {
      mock: str(rr.mock, DEFAULT_PR_FILTER_RULES.mock),
      test: str(rr.test, DEFAULT_PR_FILTER_RULES.test),
      generated: str(rr.generated, DEFAULT_PR_FILTER_RULES.generated),
      config: str(rr.config, DEFAULT_PR_FILTER_RULES.config),
      docs: str(rr.docs, DEFAULT_PR_FILTER_RULES.docs),
    },
  };
}

export function clonePrFilterConfig(c: PrFilterConfig): PrFilterConfig {
  return {
    excludeRoles: [...c.excludeRoles],
    excludeGlob: c.excludeGlob,
    rules: { ...c.rules },
  };
}

// ---------------------------------------------------------------- PR counts & search

export interface PrStateCounts {
  open: number;
  draft: number;
  merged: number;
  closed: number;
}

/** Count pull requests grouped by `open`, `draft`, `merged`, and `closed`. */
export function countPrsByState(prs: readonly { state: PrState }[]): PrStateCounts {
  const counts: PrStateCounts = { open: 0, draft: 0, merged: 0, closed: 0 };
  for (const p of prs) {
    if (p.state === "open") counts.open++;
    else if (p.state === "draft") counts.draft++;
    else if (p.state === "merged") counts.merged++;
    else if (p.state === "closed") counts.closed++;
  }
  return counts;
}

/**
 * Count active (unmerged, unclosed) pull requests (`open + draft`) shown in the sidebar
 * section badge and collapsed icon rail, excluding already merged or closed PRs.
 */
export function activePrCount(prs: readonly { state: PrState }[]): number {
  const c = countPrsByState(prs);
  return c.open + c.draft;
}

/** Match a pull request against the sidebar filter query (`title`, `headRef`, `author`, `#number`). */
export function matchesPrQuery(
  pr: Pick<PullRequest, "number" | "title" | "headRef" | "author">,
  query: string,
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return (
    pr.title.toLowerCase().includes(q) ||
    pr.headRef.toLowerCase().includes(q) ||
    pr.author.toLowerCase().includes(q) ||
    `#${pr.number}`.includes(q)
  );
}

// ---------------------------------------------------------------- PR stale diff & auto-refresh scheduling

/**
 * Determine whether an open PR's locally cached diff (`diffs[number]`) is behind the latest
 * remote PR metadata (`headSha` or `baseSha` changed due to a new push, force-push, or rebase).
 * `fetchedBaseSha` (when recorded at `pr_fetch` time) avoids false positives when `diff.baseSha`
 * is a `git merge-base` older than the remote base branch tip `pr.baseSha`.
 */
export function isPrDiffOutdated(
  pr: Pick<PullRequest, "headSha" | "baseSha"> | null | undefined,
  diff: Pick<PrLocalDiff, "headSha" | "baseSha"> | null | undefined,
  fetchedBaseSha?: string | null,
): boolean {
  if (!pr || !diff) return false;
  if (pr.headSha && diff.headSha && pr.headSha !== diff.headSha) return true;
  const baselineBase = fetchedBaseSha === undefined ? diff.baseSha : fetchedBaseSha;
  if (pr.baseSha && baselineBase && pr.baseSha !== baselineBase) return true;
  return false;
}

/** Stable signature of configured remote names (sorted). */
export function remotesConfigSignature(remotes: readonly string[] | null | undefined): string {
  if (!remotes || remotes.length === 0) return "";
  return [...remotes].sort().join(",");
}
