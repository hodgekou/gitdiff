// Run: node --experimental-strip-types --test src/lib/settingsSchema.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULTS, customEditorProblem, migrateSettings, parseSettings } from "./settingsSchema.ts";
import { setLocale } from "../i18n/index.ts";

test("missing / garbage storage yields defaults", () => {
  assert.deepEqual(parseSettings(null), DEFAULTS);
  assert.deepEqual(parseSettings("{not json"), DEFAULTS);
  assert.deepEqual(parseSettings("null"), DEFAULTS);
  assert.deepEqual(parseSettings("[1,2]"), DEFAULTS);
  assert.deepEqual(migrateSettings(42), DEFAULTS);
});

test("auto-fetch defaults to one minute and migrates old ten-minute settings", () => {
  assert.equal(parseSettings(null).autoFetchMinutes, 1);
  assert.equal(migrateSettings({ autoFetchMinutes: 10 }).autoFetchMinutes, 1);
  assert.equal(migrateSettings({ settingsVersion: 2, autoFetchMinutes: 10 }).autoFetchMinutes, 10);
  assert.equal(migrateSettings({ autoFetchMinutes: 0 }).autoFetchMinutes, 0);
  assert.equal(migrateSettings({ autoFetchMinutes: 5 }).autoFetchMinutes, 5);
});

test("wrong types fall back per field", () => {
  const s = migrateSettings({
    hiddenRefs: null,
    recent: "x",
    openTabs: [1, "a", null, "a", ""],
    theme: "neon",
    zoom: "big",
    columns: { ref: "wide", graph: 300 },
    activeTab: 5,
    autoFetchMinutes: -3,
    logLimit: 1e9,
    trustedRepos: { a: 1 },
    sidebarCollapsed: "yes",
  });
  assert.deepEqual(s.hiddenRefs, {});
  assert.deepEqual(s.recent, []);
  assert.deepEqual(s.openTabs, ["a"]);
  assert.equal(s.theme, "system");
  assert.equal(s.zoom, 1);
  assert.deepEqual(s.columns, { ...DEFAULTS.columns, graph: 300 });
  assert.equal(s.activeTab, null);
  assert.equal(s.autoFetchMinutes, 0);
  assert.equal(s.logLimit, 100_000);
  assert.deepEqual(s.trustedRepos, []);
  assert.equal(s.sidebarCollapsed, false);
});

test("valid values are kept, hiddenRefs entries sanitised, unknown keys dropped", () => {
  const s = migrateSettings({
    theme: "dark",
    zoom: 1.24,
    hiddenRefs: { "/r": ["refs/heads/a", 3, "refs/heads/a"], "/q": "bad", "/e": [] },
    trustedRepos: ["/r"],
    pullMode: "rebase",
    obsolete: true,
  });
  assert.equal(s.theme, "dark");
  assert.equal(s.zoom, 1.2);
  assert.deepEqual(s.hiddenRefs, { "/r": ["refs/heads/a"] });
  assert.deepEqual(s.trustedRepos, ["/r"]);
  assert.equal(s.pullMode, "rebase");
  assert.equal("obsolete" in s, false);
});

test("editor settings: defaults, malformed entries dropped", () => {
  assert.equal(DEFAULTS.defaultEditor, null);
  assert.deepEqual(DEFAULTS.repoEditors, {});
  assert.deepEqual(DEFAULTS.customEditors, []);
  const ok = { id: "custom:a", name: " Vim ", command: "/usr/bin/vim", args: ["{file}", "+{line}"] };
  const s = migrateSettings({
    defaultEditor: "goland",
    repoEditors: { "/r": "pycharm", "/q": 3, "/e": "", "": "vscode", "/c": "custom:a" },
    customEditors: [
      ok,
      { ...ok }, // duplicate id
      { ...ok, id: "custom:win", command: "C:\\Program Files\\Notepad++\\notepad++.exe" },
      { ...ok, id: "custom:unc", command: "\\\\server\\tools\\ed.exe" },
      { ...ok, id: "vscode" }, // not a custom id
      { ...ok, id: "custom:" }, // empty id
      { ...ok, id: "custom:rel", command: "vim" }, // relative command
      { ...ok, id: "custom:noname", name: "  " },
      { ...ok, id: "custom:args", args: "{path}" },
      { ...ok, id: "custom:argtypes", args: ["{path}", 1] },
      { ...ok, id: "custom:nul", args: ["a\u0000b"] },
      null,
      "x",
    ],
  });
  assert.equal(s.defaultEditor, "goland");
  assert.deepEqual(s.repoEditors, { "/r": "pycharm", "/c": "custom:a" });
  assert.deepEqual(s.customEditors.map((e) => e.id), ["custom:a", "custom:win", "custom:unc"]);
  assert.equal(s.customEditors[0].name, "Vim");
  assert.deepEqual(s.customEditors[0].args, ["{file}", "+{line}"]);
});

test("editor settings: wrong container types fall back", () => {
  const s = migrateSettings({ defaultEditor: 5, repoEditors: ["vscode"], customEditors: { a: 1 } });
  assert.equal(s.defaultEditor, null);
  assert.deepEqual(s.repoEditors, {});
  assert.deepEqual(s.customEditors, []);
  assert.equal(migrateSettings({ defaultEditor: "" }).defaultEditor, null);
  assert.equal(migrateSettings({ defaultEditor: "x".repeat(201) }).defaultEditor, null);
});

test("customEditorProblem explains what is wrong", () => {
  const base = { name: "Vim", command: "/usr/bin/vim", args: ["{path}"] };
  assert.equal(customEditorProblem(base), null);
  assert.equal(customEditorProblem({ ...base, args: [] }), null);
  assert.match(customEditorProblem({ ...base, name: " " }) ?? "", /名称/);
  assert.match(customEditorProblem({ ...base, command: "" }) ?? "", /命令/);
  assert.match(customEditorProblem({ ...base, command: "bin/vim" }) ?? "", /绝对路径/);
  assert.equal(customEditorProblem({ ...base, command: "D:/tools/ed.exe" }), null);
  assert.ok(customEditorProblem({ ...base, args: Array(65).fill("x") }));
});

test("customEditorProblem in English", () => {
  const base = { name: "Vim", command: "/usr/bin/vim", args: ["{path}"] };
  setLocale("en");
  try {
    assert.equal(customEditorProblem({ ...base, name: " " }), "Enter a name");
    assert.equal(customEditorProblem({ ...base, name: "x".repeat(101) }), "The name can't be longer than 100 characters");
    assert.equal(customEditorProblem({ ...base, command: "bin/vim" }), "The command must be an absolute path");
    assert.equal(customEditorProblem({ ...base, args: Array(65).fill("x") }), "No more than 64 arguments");
    // validation itself does not depend on the language
    assert.equal(migrateSettings({ customEditors: [{ id: "custom:v", ...base }] }).customEditors.length, 1);
  } finally {
    setLocale("zh-CN");
  }
});

test("diff layout / range / context: defaults and migration from the old single diffMode", () => {
  const d = migrateSettings({});
  assert.equal(d.diffLayout, "unified");
  assert.equal(d.diffRange, "hunks");
  assert.equal(d.diffContext, 3);
  assert.deepEqual(
    [migrateSettings({ diffMode: "hunk" }), migrateSettings({ diffMode: "inline" }), migrateSettings({ diffMode: "split" })].map((s) => [
      s.diffLayout,
      s.diffRange,
    ]),
    [
      ["unified", "hunks"],
      ["unified", "full"],
      ["split", "hunks"],
    ],
  );
  // new fields win over the legacy one
  const s = migrateSettings({ diffMode: "inline", diffLayout: "split", diffRange: "hunks", diffContext: 10 });
  assert.deepEqual([s.diffLayout, s.diffRange, s.diffContext], ["split", "hunks", 10]);
  assert.equal(migrateSettings({ diffContext: -4 }).diffContext, 1, "clamped: staging needs context");
  assert.equal(migrateSettings({ diffContext: "x" }).diffContext, 3);
});

test("fields of the removed GitHub account binding are dropped", () => {
  const ok = { login: "octocat", alias: "github-octocat", name: "Octo Cat", email: "1+octocat@users.noreply.github.com" };
  const s = migrateSettings({
    defaultAccount: ok,
    accountProfiles: { "octocat:github-octocat": ok },
    accountDefaultExcluded: ["/r"],
    accountSuggestDismissed: ["/r"],
    theme: "dark",
  });
  for (const k of ["defaultAccount", "accountProfiles", "accountDefaultExcluded", "accountSuggestDismissed"]) {
    assert.ok(!(k in s), `${k} should be dropped`);
  }
  assert.equal(s.theme, "dark");
  assert.deepEqual(parseSettings(JSON.stringify(s)), s);
});

test("worktree column settings: width clamped, hidden columns sanitised", () => {
  const d = migrateSettings({});
  assert.equal(d.worktreeWidth, DEFAULTS.worktreeWidth);
  assert.deepEqual(d.hiddenColumns, []);
  const s = migrateSettings({ worktreeWidth: 5, hiddenColumns: ["sha", "bogus", "worktree", 7] });
  assert.equal(s.worktreeWidth, 40);
  assert.deepEqual(s.hiddenColumns, ["worktree", "sha"]);
  // hiding every column would leave an empty table: treated as "nothing hidden"
  const all = migrateSettings({ hiddenColumns: ["worktree", "ref", "graph", "message", "author", "date", "sha"] });
  assert.deepEqual(all.hiddenColumns, []);
});

test("starredSelf: defaults to false, keeps boolean, rejects wrong types", () => {
  assert.equal(DEFAULTS.starredSelf, false);
  assert.equal(migrateSettings({}).starredSelf, false);
  assert.equal(migrateSettings({ starredSelf: true }).starredSelf, true);
  assert.equal(migrateSettings({ starredSelf: "yes" }).starredSelf, false);
  assert.equal(migrateSettings({ starredSelf: 1 }).starredSelf, false);
  assert.equal(migrateSettings({ starredSelf: null }).starredSelf, false);
});

test("autoUpdate: defaults to true, respects false, rejects wrong types", () => {
  assert.equal(DEFAULTS.autoUpdate, true);
  assert.equal(migrateSettings({}).autoUpdate, true);
  assert.equal(migrateSettings({ autoUpdate: false }).autoUpdate, false);
  assert.equal(migrateSettings({ autoUpdate: true }).autoUpdate, true);
  assert.equal(migrateSettings({ autoUpdate: "no" }).autoUpdate, true);
  assert.equal(migrateSettings({ autoUpdate: 0 }).autoUpdate, true);
  assert.equal(migrateSettings({ autoUpdate: null }).autoUpdate, true);
});

test("gh account bindings and parent/fork choices: validated, unknown shapes dropped", () => {
  assert.deepEqual(DEFAULTS.ghAccounts, {});
  assert.deepEqual(DEFAULTS.prTargets, {});
  const s = migrateSettings({
    ghAccounts: {
      "github.com/aftership/x": { login: "hodge1997", manual: true },
      "github.com/hodgekou/gitdiff": { login: "hodgekou" },
      "github.com/a/b": { login: "-bad" },
      "gitlab.com/a/b": { login: "ok" },
      "github.com/a": { login: "ok" },
      "github.com/c/d": "hodgekou",
    },
    prTargets: { "/r/.git": "fork", "/s/.git": "parent", "/t/.git": "other", "": "fork" },
  });
  assert.deepEqual(s.ghAccounts, {
    "github.com/aftership/x": { login: "hodge1997", manual: true },
    "github.com/hodgekou/gitdiff": { login: "hodgekou", manual: false },
  });
  assert.deepEqual(s.prTargets, { "/r/.git": "fork", "/s/.git": "parent" });
  assert.deepEqual(migrateSettings({ ghAccounts: [], prTargets: null }).ghAccounts, {});
  assert.deepEqual(parseSettings(JSON.stringify(s)), s);
});

test("diff scope: file by default, all kept, junk falls back", () => {
  assert.equal(migrateSettings({}).diffScope, "file");
  assert.equal(migrateSettings({ diffScope: "all" }).diffScope, "all");
  assert.equal(migrateSettings({ diffScope: "everything" }).diffScope, "file");
});
