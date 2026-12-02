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

test("accountSuggestDismissed: string list, sanitised", () => {
  assert.deepEqual(migrateSettings({}).accountSuggestDismissed, []);
  assert.deepEqual(migrateSettings({ accountSuggestDismissed: "x" }).accountSuggestDismissed, []);
  assert.deepEqual(migrateSettings({ accountSuggestDismissed: ["/a", 1, "", "/a", "/b"] }).accountSuggestDismissed, ["/a", "/b"]);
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

test("default account: kept when well-formed, dropped otherwise", () => {
  assert.equal(DEFAULTS.defaultAccount, null);
  assert.deepEqual(DEFAULTS.accountDefaultExcluded, []);
  const ok = { login: "octocat", alias: "github-octocat", name: "Octo Cat", email: "1+octocat@users.noreply.github.com" };
  const s = migrateSettings({ defaultAccount: { ...ok, extra: 1 }, accountDefaultExcluded: ["/r", "/r", 3, ""] });
  assert.deepEqual(s.defaultAccount, ok);
  assert.deepEqual(s.accountDefaultExcluded, ["/r"]);
  // logins the backend accepts (it only forbids a leading hyphen) survive a restart
  assert.equal(migrateSettings({ defaultAccount: { ...ok, login: "a--b-" } }).defaultAccount?.login, "a--b-");
  for (const bad of [
    null,
    "octocat",
    { ...ok, login: "-bad" },
    { ...ok, alias: "has space" },
    { ...ok, alias: "" },
    { ...ok, name: "a\nb" },
    { ...ok, name: "<x>" },
    { ...ok, name: "-n" },
    { ...ok, name: " padded " },
    { ...ok, email: "-x@a.b" },
    { ...ok, email: "a@b..c" },
    { ...ok, email: "nope" },
    { ...ok, email: undefined },
  ]) {
    assert.equal(migrateSettings({ defaultAccount: bad }).defaultAccount, null, JSON.stringify(bad));
  }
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

test("profiles stay independent when two SSH aliases authenticate as the same login", () => {
  const work = { login: "Octocat", alias: "gh-work", name: "Work", email: "work@example.com" };
  const home = { ...work, alias: "gh-home", name: "Home", email: "home@example.com" };
  const settings = migrateSettings({ defaultAccount: work, accountProfiles: { octocat: home } });
  assert.deepEqual(settings.accountProfiles, { "octocat:gh-work": work, "octocat:gh-home": home });
  assert.deepEqual(parseSettings(JSON.stringify(settings)), settings);
});
