// Run: node --experimental-strip-types --test src/lib/editorChoice.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { chooseEditor, editorOptions, shortEditorName } from "./editorChoice.ts";

const vscode = { id: "vscode", name: "Visual Studio Code", supportsLine: true };
const goland = { id: "goland", name: "GoLand", supportsLine: true };
const xcode = { id: "xcode", name: "Xcode", supportsLine: false };
const vim = { id: "custom:1", name: "MacVim", command: "/Applications/MacVim.app", args: ["{file}", "+{line}"] };
const nano = { id: "custom:2", name: "nano", command: "/usr/bin/nano", args: ["{path}"] };

test("no editors at all -> null", () => {
  assert.equal(chooseEditor({ installed: [], custom: [] }), null);
  assert.equal(chooseEditor({ installed: [], custom: [], repoEditor: "vscode", recommended: ["goland"], defaultEditor: "vscode" }), null);
});

test("repo override wins over everything", () => {
  const c = chooseEditor({ installed: [vscode, goland], custom: [vim], repoEditor: "custom:1", recommended: ["goland"], defaultEditor: "vscode" });
  assert.equal(c?.editor.id, "custom:1");
  assert.equal(c?.source, "repo");
  assert.equal(c?.editor.custom?.command, "/Applications/MacVim.app");
});

test("unavailable repo override falls through to recommendation", () => {
  const c = chooseEditor({ installed: [vscode, goland], custom: [], repoEditor: "cursor", recommended: ["rustrover", "goland"], defaultEditor: "vscode" });
  assert.equal(c?.editor.id, "goland");
  assert.equal(c?.source, "recommended");
});

test("recommendations only match installed catalog editors (never a custom id)", () => {
  const c = chooseEditor({ installed: [vscode], custom: [vim], recommended: ["custom:1", "goland"], defaultEditor: null });
  assert.equal(c?.editor.id, "vscode");
  assert.equal(c?.source, "first");
});

test("global default when nothing recommended is installed", () => {
  const c = chooseEditor({ installed: [vscode, goland], custom: [nano], recommended: ["pycharm"], defaultEditor: "custom:2" });
  assert.equal(c?.editor.id, "custom:2");
  assert.equal(c?.source, "default");
});

test("missing default -> first installed, then first custom", () => {
  assert.equal(chooseEditor({ installed: [goland, vscode], custom: [nano], defaultEditor: "zed" })?.editor.id, "goland");
  const c = chooseEditor({ installed: [], custom: [nano, vim], defaultEditor: "zed" });
  assert.equal(c?.editor.id, "custom:2");
  assert.equal(c?.source, "first");
});

test("options: catalog order, then custom; custom line support from {line}; duplicate ids skipped", () => {
  const o = editorOptions([vscode, xcode], [vim, nano, { ...nano, id: "vscode" }]);
  assert.deepEqual(o.map((x) => x.id), ["vscode", "xcode", "custom:1", "custom:2"]);
  assert.deepEqual(o.map((x) => x.supportsLine), [true, false, true, false]);
  assert.equal(o[0].custom, null);
});

test("short names", () => {
  assert.equal(shortEditorName(vscode), "VS Code");
  assert.equal(shortEditorName(goland), "GoLand");
});
