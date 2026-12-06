// Settings shape, defaults and validation of what was persisted (pure, unit-tested).
// Persisted data may be from another version, hand-edited or corrupted: every field is type- and
// range-checked and falls back to its default, so a bad value can never crash a consumer.
import type { CustomEditor } from "../api/editors";
import { m } from "../i18n/locales/lib.ts";
import { cleanHiddenColumns, type GraphColumn } from "./worktree.ts";
import {
  clonePrFilterConfig,
  DEFAULT_PR_FILTER_CONFIG,
  sanitizePrFilterConfig,
  type PrFilterConfig,
} from "./prFilter.ts";
import { isGhLogin, type AccountBinding, type PrTargetPref } from "./ghAccount.ts";

export type Theme = "system" | "light" | "dark";
export type Language = "system" | "zh-CN" | "en";
export type DiffLayout = "unified" | "split";
/** What a diff shows: only the changed hunks (with context lines), or the whole file. */
export type DiffRange = "hunks" | "full";
/** How a diff is rendered (layout and range are independent). */
export interface DiffMode {
  layout: DiffLayout;
  range: DiffRange;
  /** context lines around each hunk when range = "hunks" */
  context: number;
}
/** What the diff view shows: the open file, or all files of the right panel's list in one scroll. */
export type DiffScope = "file" | "all";
export const DIFF_CONTEXT_CHOICES = [3, 5, 10, 25] as const;
export type PullMode = "ff-only" | "merge" | "rebase";

export interface Columns { ref: number; graph: number; author: number; date: number; sha: number }

export interface Settings {
  theme: Theme;
  language: Language;
  diffLayout: DiffLayout;
  diffRange: DiffRange;
  diffContext: number;
  /** diff view: one file at a time, or every file of the list in one scroll */
  diffScope: DiffScope;
  showWhitespace: boolean;
  ignoreWhitespace: boolean;
  zoom: number; // 0.7 - 1.6
  pullMode: PullMode;
  fileListMode: "path" | "tree";
  columns: Columns;
  /** width of the graph's WORKTREE column (shown only while the repository has linked worktrees) */
  worktreeWidth: number;
  /** graph columns the user hid (header menu); never all of them */
  hiddenColumns: GraphColumn[];
  sidebarWidth: number;
  sidebarCollapsed: boolean;
  /** show item counts in the sidebar's section headers, remote rows and collapsed rail */
  sidebarCounts: boolean;
  rightWidth: number;
  terminalHeight: number;
  /** share of the WIP panel's file area taken by Unstaged Files (the rest is Staged Files) */
  wipSplit: number;
  /** height of the commit box's Description field, px */
  commitDescHeight: number;
  /** commit box folded down to its header */
  commitBoxCollapsed: boolean;
  recent: string[]; // repo roots, most recent first
  openTabs: string[];
  activeTab: string | null;
  hiddenRefs: Record<string, string[]>; // repo root -> full ref names hidden from graph
  terminalShell: string; // "" = default shell
  autoFetchMinutes: number; // 0 = off
  logLimit: number;
  /** repo roots whose own config / hooks the user agreed to let git run */
  trustedRepos: string[];
  /** global default editor id (catalog id or "custom:…"); null = automatic */
  defaultEditor: string | null;
  /** repo root -> editor id last used for that repo */
  repoEditors: Record<string, string>;
  /** user-defined editors (Settings → 编辑器 / IDE) */
  customEditors: CustomEditor[];
  prFilterGlobal: PrFilterConfig;
  /** repo root -> project-specific PR file type filter override (absent = inherit global) */
  prFilterProjects: Record<string, PrFilterConfig>;
  /** repository (familyKey: its shared git dir) -> branch names skipped by branch cleanup; absent = DEFAULT_SKIPS */
  cleanupSkips: Record<string, string[]>;
  /** repository (familyKey) -> full ref of the base branch chosen in branch cleanup; absent = automatic */
  cleanupBase: Record<string, string>;
  /** branch cleanup's "last commit older than" period, as last chosen */
  cleanupPeriod: "3d" | "1w" | "1m" | "3m";
  /** repository (github.com/owner/repo of its anchor remote, lower case) -> gh account its pull requests are read as */
  ghAccounts: Record<string, AccountBinding>;
  /** repository (familyKey) -> which pull requests a fork shows; absent = the parent's */
  prTargets: Record<string, PrTargetPref>;
  /** this app's own GitHub repo was starred via one-click `gh` star */
  starredSelf: boolean;
  /** check for updates and pre-download them in the background */
  autoUpdate: boolean;
}

export const DEFAULTS: Settings = {
  theme: "system",
  language: "system",
  diffLayout: "unified",
  diffRange: "hunks",
  diffContext: 3,
  diffScope: "file",
  showWhitespace: false,
  ignoreWhitespace: false,
  zoom: 1,
  pullMode: "ff-only",
  fileListMode: "path",
  columns: { ref: 170, graph: 200, author: 100, date: 124, sha: 68 },
  worktreeWidth: 150,
  hiddenColumns: [],
  sidebarWidth: 260,
  sidebarCollapsed: false,
  sidebarCounts: false,
  rightWidth: 380,
  terminalHeight: 260,
  wipSplit: 0.5,
  commitDescHeight: 64,
  commitBoxCollapsed: false,
  recent: [],
  openTabs: [],
  activeTab: null,
  hiddenRefs: {},
  terminalShell: "",
  autoFetchMinutes: 1,
  logLimit: 5000,
  trustedRepos: [],
  defaultEditor: null,
  repoEditors: {},
  customEditors: [],
  prFilterGlobal: clonePrFilterConfig(DEFAULT_PR_FILTER_CONFIG),
  prFilterProjects: {},
  cleanupSkips: {},
  cleanupBase: {},
  cleanupPeriod: "3m",
  ghAccounts: {},
  prTargets: {},
  starredSelf: false,
  autoUpdate: true,
};

// Editors
export const CUSTOM_PREFIX = "custom:";
export const DEFAULT_EDITOR_ARGS = ["{path}"];
const MAX_EDITOR_ID = 200;
const MAX_CUSTOM_EDITORS = 50;
const MAX_ARGS = 64;
const MAX_ARG_LEN = 4096;
const MAX_NAME = 100;
const MAX_COMMAND = 4096;

/** An editor id as stored in settings: non-empty, bounded, no control characters. */
export function isEditorId(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= MAX_EDITOR_ID && !/[\u0000-\u001f]/.test(v);
}

/** Absolute path on macOS (/…) or Windows (C:\… / C:/… / \\server\share…). */
export function isAbsolutePath(p: string): boolean {
  return p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p) || /^\\\\[^\\]/.test(p);
}

/** Why a custom editor can't be saved / used (current locale, shown in Settings), or null when it is fine. */
export function customEditorProblem(e: { name: string; command: string; args: string[] }): string | null {
  if (!e.name.trim()) return m.t("editorNoName");
  if (e.name.trim().length > MAX_NAME) return m.t("editorNameTooLong", { max: MAX_NAME });
  const cmd = e.command.trim();
  if (!cmd) return m.t("editorNoCommand");
  if (cmd.length > MAX_COMMAND || cmd.includes("\u0000")) return m.t("editorBadCommand");
  if (!isAbsolutePath(cmd)) return m.t("editorNotAbsolute");
  if (e.args.length > MAX_ARGS) return m.t("editorTooManyArgs", { max: MAX_ARGS });
  if (e.args.some((a) => a.length > MAX_ARG_LEN || a.includes("\u0000"))) return m.t("editorBadArgs");
  return null;
}

/** One stored custom editor, or null when malformed (dropped on load). */
function customEditor(v: unknown): CustomEditor | null {
  if (!isObj(v)) return null;
  const { id, name, command, args } = v;
  if (!isEditorId(id) || !id.startsWith(CUSTOM_PREFIX) || id.length === CUSTOM_PREFIX.length) return null;
  if (typeof name !== "string" || typeof command !== "string" || !Array.isArray(args)) return null;
  if (!args.every((a) => typeof a === "string")) return null;
  const e = { id, name: name.trim(), command: command.trim(), args: args as string[] };
  return customEditorProblem(e) ? null : e;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function oneOf<T extends string>(v: unknown, allowed: readonly T[], def: T): T {
  return typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T) : def;
}
function bool(v: unknown, def: boolean): boolean {
  return typeof v === "boolean" ? v : def;
}
/** finite number clamped to [min, max]; `int` rounds */
function num(v: unknown, def: number, min: number, max: number, int = false): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return def;
  const x = int ? Math.round(v) : v;
  return Math.min(max, Math.max(min, x));
}
/** array of non-empty strings (deduplicated, capped) */
function strList(v: unknown, max = 500): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const x of v) if (typeof x === "string" && x && !out.includes(x)) out.push(x);
  return out.slice(0, max);
}

/** Validate / migrate a parsed settings object (anything) into a complete Settings; unknown fields are dropped. */
export function migrateSettings(raw: unknown): Settings {
  const p = isObj(raw) ? raw : {};
  const d = DEFAULTS;
  const c = isObj(p.columns) ? p.columns : {};
  const hiddenRefs: Record<string, string[]> = {};
  if (isObj(p.hiddenRefs)) {
    for (const [root, list] of Object.entries(p.hiddenRefs)) {
      const l = strList(list, 100_000);
      if (l.length) hiddenRefs[root] = l;
    }
  }
  const repoEditors: Record<string, string> = {};
  if (isObj(p.repoEditors)) {
    for (const [root, id] of Object.entries(p.repoEditors).slice(0, 10_000)) if (root && isEditorId(id)) repoEditors[root] = id;
  }
  const customEditors: CustomEditor[] = [];
  if (Array.isArray(p.customEditors)) {
    for (const x of p.customEditors) {
      const e = customEditor(x);
      if (e && !customEditors.some((c) => c.id === e.id)) customEditors.push(e);
      if (customEditors.length >= MAX_CUSTOM_EDITORS) break;
    }
  }
  const prFilterProjects: Record<string, PrFilterConfig> = {};
  if (isObj(p.prFilterProjects)) {
    for (const [root, cfg] of Object.entries(p.prFilterProjects).slice(0, 10_000)) {
      if (root) prFilterProjects[root] = sanitizePrFilterConfig(cfg);
    }
  }
  const cleanupSkips: Record<string, string[]> = {};
  if (isObj(p.cleanupSkips)) {
    for (const [repo, list] of Object.entries(p.cleanupSkips).slice(0, 10_000)) {
      // an empty list is kept: the user unskipped every default
      if (repo && Array.isArray(list)) cleanupSkips[repo] = strList(list, 10_000);
    }
  }
  const cleanupBase: Record<string, string> = {};
  if (isObj(p.cleanupBase)) {
    for (const [repo, ref] of Object.entries(p.cleanupBase).slice(0, 10_000)) {
      if (repo && typeof ref === "string" && /^refs\/(heads|remotes)\/./.test(ref) && ref.length <= 1024) cleanupBase[repo] = ref;
    }
  }
  const ghAccounts: Record<string, AccountBinding> = {};
  if (isObj(p.ghAccounts)) {
    for (const [key, b] of Object.entries(p.ghAccounts).slice(0, 10_000)) {
      if (/^github\.com\/[^/]+\/[^/]+$/.test(key) && key.length <= 300 && isObj(b) && isGhLogin(b.login)) {
        ghAccounts[key] = { login: b.login, manual: b.manual === true };
      }
    }
  }
  const prTargets: Record<string, PrTargetPref> = {};
  if (isObj(p.prTargets)) {
    for (const [repo, v] of Object.entries(p.prTargets).slice(0, 10_000)) {
      if (repo && (v === "parent" || v === "fork")) prTargets[repo] = v;
    }
  }
  return {
    theme: oneOf(p.theme, ["system", "light", "dark"], d.theme),
    language: oneOf(p.language, ["system", "zh-CN", "en"], d.language),
    // Older versions had one `diffMode` (hunk = unified hunks, inline = unified full file,
    // split = side by side full file); side by side now maps to side by side + hunks.
    diffLayout: oneOf(p.diffLayout, ["unified", "split"], p.diffMode === "split" ? "split" : d.diffLayout),
    diffRange: oneOf(p.diffRange, ["hunks", "full"], p.diffMode === "inline" ? "full" : d.diffRange),
    // at least 1: `git apply` refuses zero-context patches without --unidiff-zero (hunk / line staging)
    diffContext: num(p.diffContext, d.diffContext, 1, 100, true),
    diffScope: oneOf(p.diffScope, ["file", "all"], d.diffScope),
    showWhitespace: bool(p.showWhitespace, d.showWhitespace),
    ignoreWhitespace: bool(p.ignoreWhitespace, d.ignoreWhitespace),
    zoom: Math.round(num(p.zoom, d.zoom, 0.7, 1.6) * 10) / 10,
    pullMode: oneOf(p.pullMode, ["ff-only", "merge", "rebase"], d.pullMode),
    fileListMode: oneOf(p.fileListMode, ["path", "tree"], d.fileListMode),
    columns: {
      ref: num(c.ref, d.columns.ref, 40, 2000),
      graph: num(c.graph, d.columns.graph, 40, 2000),
      author: num(c.author, d.columns.author, 40, 2000),
      date: num(c.date, d.columns.date, 40, 2000),
      sha: num(c.sha, d.columns.sha, 40, 2000),
    },
    worktreeWidth: num(p.worktreeWidth, d.worktreeWidth, 40, 2000),
    hiddenColumns: cleanHiddenColumns(p.hiddenColumns),
    sidebarWidth: num(p.sidebarWidth, d.sidebarWidth, 180, 520),
    sidebarCollapsed: bool(p.sidebarCollapsed, d.sidebarCollapsed),
    sidebarCounts: bool(p.sidebarCounts, d.sidebarCounts),
    rightWidth: num(p.rightWidth, d.rightWidth, 280, 720),
    terminalHeight: num(p.terminalHeight, d.terminalHeight, 120, 800),
    wipSplit: num(p.wipSplit, d.wipSplit, 0.1, 0.9),
    commitDescHeight: num(p.commitDescHeight, d.commitDescHeight, 40, 1200, true),
    commitBoxCollapsed: bool(p.commitBoxCollapsed, d.commitBoxCollapsed),
    recent: strList(p.recent, 20),
    openTabs: strList(p.openTabs, 100),
    activeTab: typeof p.activeTab === "string" && p.activeTab ? p.activeTab : null,
    hiddenRefs,
    terminalShell: typeof p.terminalShell === "string" ? p.terminalShell.slice(0, 1024) : d.terminalShell,
    // Older saves persisted the 10-minute default alongside explicit preferences.
    autoFetchMinutes: p.settingsVersion === undefined && p.autoFetchMinutes === 10
      ? d.autoFetchMinutes
      : num(p.autoFetchMinutes, d.autoFetchMinutes, 0, 1440, true),
    logLimit: num(p.logLimit, d.logLimit, 100, 100_000, true),
    trustedRepos: strList(p.trustedRepos, 10_000),
    defaultEditor: isEditorId(p.defaultEditor) ? p.defaultEditor : null,
    repoEditors,
    customEditors,
    prFilterGlobal: sanitizePrFilterConfig(p.prFilterGlobal),
    prFilterProjects,
    cleanupSkips,
    cleanupBase,
    cleanupPeriod: (["3d", "1w", "1m", "3m"] as const).find((x) => x === p.cleanupPeriod) ?? d.cleanupPeriod,
    ghAccounts,
    prTargets,
    starredSelf: bool(p.starredSelf, d.starredSelf),
    autoUpdate: bool(p.autoUpdate, d.autoUpdate),
  };
}

/** null / garbage -> defaults. */
export function parseSettings(text: string | null): Settings {
  if (!text) return migrateSettings({});
  try {
    return migrateSettings(JSON.parse(text));
  } catch {
    return migrateSettings({});
  }
}
