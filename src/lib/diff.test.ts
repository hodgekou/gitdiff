// Run: node --experimental-strip-types --test src/lib/diff.test.ts
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import {
  parseDiff,
  buildPatch,
  pairLines,
  wordDiff,
  hunkWordRanges,
  splitPairs,
  buildSides,
  visualWidth,
  changeStarts,
  unquotePath,
  conflictRegions,
  newSideLine,
  hiddenAbove,
  ConflictPart,
} from "./diff.ts";

const MOD = `diff --git a/src/a.go b/src/a.go
index 1111111..2222222 100644
--- a/src/a.go
+++ b/src/a.go
@@ -1,6 +1,7 @@ package main
 one
-two
-three
+TWO
+THREE
+four
 five
 six
 seven
@@ -20,4 +21,3 @@ func x() {
 a
-b
 c
 d
`;

test("parse modification with two hunks", () => {
  const [f] = parseDiff(MOD);
  assert.equal(f.oldPath, "src/a.go");
  assert.equal(f.newPath, "src/a.go");
  assert.equal(f.isNew, false);
  assert.equal(f.header.length, 4);
  assert.equal(f.hunks.length, 2);
  const h = f.hunks[0];
  assert.deepEqual([h.oldStart, h.oldCount, h.newStart, h.newCount], [1, 6, 1, 7]);
  assert.equal(h.section, "package main");
  assert.deepEqual(
    h.lines.map((l) => [l.type, l.oldNo, l.newNo, l.text]),
    [
      ["ctx", 1, 1, "one"],
      ["del", 2, null, "two"],
      ["del", 3, null, "three"],
      ["add", null, 2, "TWO"],
      ["add", null, 3, "THREE"],
      ["add", null, 4, "four"],
      ["ctx", 4, 5, "five"],
      ["ctx", 5, 6, "six"],
      ["ctx", 6, 7, "seven"],
    ],
  );
  const h2 = f.hunks[1];
  assert.deepEqual(h2.lines.map((l) => [l.oldNo, l.newNo]), [[20, 21], [21, null], [22, 22], [23, 23]]);
});

test("parse new file, deleted file, rename, mode change, binary, empty", () => {
  const nf = parseDiff(`diff --git a/n.txt b/n.txt
new file mode 100644
index 0000000..e69de29
--- /dev/null
+++ b/n.txt
@@ -0,0 +1,2 @@
+x
+y
`)[0];
  assert.equal(nf.isNew, true);
  assert.equal(nf.oldPath, null);
  assert.equal(nf.newPath, "n.txt");
  assert.equal(nf.newMode, "100644");
  assert.deepEqual(nf.hunks[0].lines.map((l) => l.newNo), [1, 2]);

  const del = parseDiff(`diff --git a/d.txt b/d.txt
deleted file mode 100755
index e69de29..0000000
--- a/d.txt
+++ /dev/null
@@ -1 +0,0 @@
-gone
`)[0];
  assert.equal(del.isDeleted, true);
  assert.equal(del.newPath, null);
  assert.equal(del.oldMode, "100755");
  assert.deepEqual([del.hunks[0].oldCount, del.hunks[0].newCount], [1, 0]);

  const ren = parseDiff(`diff --git a/old name.txt b/new name.txt
similarity index 90%
rename from old name.txt
rename to new name.txt
index 1..2 100644
--- a/old name.txt\t
+++ b/new name.txt\t
@@ -1 +1 @@
-a
+b
`)[0];
  assert.equal(ren.isRename, true);
  assert.equal(ren.oldPath, "old name.txt");
  assert.equal(ren.newPath, "new name.txt");

  const mode = parseDiff(`diff --git a/run.sh b/run.sh
old mode 100644
new mode 100755
`);
  assert.equal(mode.length, 1);
  assert.equal(mode[0].hunks.length, 0);
  assert.equal(mode[0].oldMode, "100644");
  assert.equal(mode[0].newMode, "100755");
  assert.equal(mode[0].oldPath, "run.sh");
  assert.equal(mode[0].newPath, "run.sh");

  const bin = parseDiff(`diff --git a/i.png b/i.png
index 1..2 100644
Binary files a/i.png and b/i.png differ
`)[0];
  assert.equal(bin.isBinary, true);
  assert.equal(buildPatch(bin, [{ hunk: 0 }], false), null);

  assert.deepEqual(parseDiff(""), []);
});

test("parse quoted paths", () => {
  assert.equal(unquotePath('"a/t\\303\\251st\\tx"'), "a/tést\tx");
  const [f] = parseDiff(`diff --git "a/t\\303\\251st" "b/t\\303\\251st"
index 1..2 100644
--- "a/t\\303\\251st"
+++ "b/t\\303\\251st"
@@ -1 +1 @@
-a
+b
`);
  assert.equal(f.oldPath, "tést");
  assert.equal(f.newPath, "tést");
});

test("parse quoted paths with literal supplementary characters and escaped bytes", () => {
  const path = "🧪é\tlog";
  const [file] = parseDiff(String.raw`diff --git "a/🧪\303\251\tlog" "b/🧪\303\251\tlog"
old mode 100644
new mode 100755
`);
  assert.equal(file.oldPath, path);
  assert.equal(file.newPath, path);
});

test("parse and stage a Git hunk whose function context contains a Unicode line separator", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "gitdiff-hunk-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  const path = join(cwd, "sample.txt");
  const prefix = "function example\u2028name()\n" + "  context\n".repeat(8);
  writeFileSync(path, prefix + "  before\n");
  git("add", "sample.txt");
  const changed = prefix + "  after\n";
  writeFileSync(path, changed);
  const [file] = parseDiff(git("diff", "--no-ext-diff", "--no-color", "--unified=3"));
  assert.equal(file.hunks.length, 1);
  assert.equal(file.hunks[0].section, "function example\u2028name()");
  const patch = buildPatch(file, [{ hunk: 0 }], false);
  assert.ok(patch);
  execFileSync("git", ["apply", "--cached", "-"], { cwd, input: patch });
  assert.equal(git("show", ":sample.txt"), changed);
});

test("parse keeps CR in raw, strips for display; no-newline markers", () => {
  const [f] = parseDiff("diff --git a/w b/w\n--- a/w\n+++ b/w\n@@ -1,2 +1,2 @@\n x\r\n-y\r\n\\ No newline at end of file\n+y\r\n");
  const ls = f.hunks[0].lines;
  assert.equal(ls[0].raw, "x\r");
  assert.equal(ls[0].text, "x");
  assert.equal(ls[1].noNewlineAtEnd, true);
  assert.equal(ls[2].noNewlineAtEnd, false);
  const p = buildPatch(f, [{ hunk: 0 }], false)!;
  assert.ok(p.includes(" x\r\n-y\r\n\\ No newline at end of file\n+y\r\n"));
});

test("parse multiple files and diff text containing 'diff --git' as content", () => {
  const files = parseDiff(`diff --git a/a b/a
--- a/a
+++ b/a
@@ -1 +1,2 @@
 x
+-- not a header
diff --git a/b b/b
--- a/b
+++ b/b
@@ -1 +1 @@
-diff --git a/z b/z
+y
`);
  assert.equal(files.length, 2);
  assert.equal(files[0].hunks[0].lines[1].text, "-- not a header");
  assert.equal(files[1].hunks[0].lines[0].text, "diff --git a/z b/z");
});

test("stage whole hunk: forward patch keeps hunk, recomputes header", () => {
  const [f] = parseDiff(MOD);
  const p = buildPatch(f, [{ hunk: 1 }], false);
  assert.equal(
    p,
    `diff --git a/src/a.go b/src/a.go
index 1111111..2222222 100644
--- a/src/a.go
+++ b/src/a.go
@@ -20,4 +20,3 @@ func x() {
 a
-b
 c
 d
`,
  );
});

test("unstage / discard whole hunk: reverse patch positions by new side", () => {
  const [f] = parseDiff(MOD);
  const p = buildPatch(f, [{ hunk: 1 }], true)!;
  assert.ok(p.includes("@@ -21,4 +21,3 @@ func x() {\n a\n-b\n c\n d\n"), p);
});

test("stage selected lines (forward)", () => {
  const [f] = parseDiff(MOD);
  // select "-two" (1) and "+TWO" (3) only
  const p = buildPatch(f, [{ hunk: 0, lines: new Set([1, 3]) }], false)!;
  const body = p.split("\n").slice(4).join("\n");
  assert.equal(
    body,
    `@@ -1,6 +1,6 @@ package main
 one
-two
 three
+TWO
 five
 six
 seven
`,
  );
});

test("stage only additions (forward): unselected '-' become context", () => {
  const [f] = parseDiff(MOD);
  const p = buildPatch(f, [{ hunk: 0, lines: new Set([5]) }], false)!;
  const body = p.split("\n").slice(4).join("\n");
  assert.equal(body, `@@ -1,6 +1,7 @@ package main\n one\n two\n three\n+four\n five\n six\n seven\n`);
});

test("unstage / discard selected lines (reverse)", () => {
  const [f] = parseDiff(MOD);
  // select "-three" (2) and "+four" (5)
  const p = buildPatch(f, [{ hunk: 0, lines: new Set([2, 5]) }], true)!;
  const body = p.split("\n").slice(4).join("\n");
  assert.equal(
    body,
    `@@ -1,7 +1,7 @@ package main
 one
-three
 TWO
 THREE
+four
 five
 six
 seven
`,
  );
});

test("selection without changes returns null", () => {
  const [f] = parseDiff(MOD);
  assert.equal(buildPatch(f, [{ hunk: 0, lines: new Set([0]) }], false), null);
  assert.equal(buildPatch(f, [{ hunk: 0, lines: new Set() }], true), null);
  assert.equal(buildPatch(f, [], false), null);
});

test("multi-hunk patch accumulates delta in starts", () => {
  const [f] = parseDiff(MOD);
  const p = buildPatch(f, [{ hunk: 1 }, { hunk: 0 }], false)!;
  assert.ok(p.includes("@@ -1,6 +1,7 @@"));
  assert.ok(p.includes("@@ -20,4 +21,3 @@"));
  const r = buildPatch(f, [{ hunk: 0 }, { hunk: 1 }], true)!;
  assert.ok(r.includes("@@ -1,6 +1,7 @@"));
  assert.ok(r.includes("@@ -20,4 +21,3 @@"));
});

const NEWFILE = `diff --git a/n.txt b/n.txt
new file mode 100644
index 0000000..1234567
--- /dev/null
+++ b/n.txt
@@ -0,0 +1,3 @@
+a
+b
+c
`;

test("new file: stage selected lines keeps new-file header", () => {
  const [f] = parseDiff(NEWFILE);
  const p = buildPatch(f, [{ hunk: 0, lines: new Set([0, 2]) }], false);
  assert.equal(
    p,
    `diff --git a/n.txt b/n.txt
new file mode 100644
index 0000000..1234567
--- /dev/null
+++ b/n.txt
@@ -0,0 +1,2 @@
+a
+c
`,
  );
});

test("new file: partial reverse rewrites to modification header", () => {
  const [f] = parseDiff(NEWFILE);
  const p = buildPatch(f, [{ hunk: 0, lines: new Set([1]) }], true);
  assert.equal(p, `diff --git a/n.txt b/n.txt\n--- a/n.txt\n+++ b/n.txt\n@@ -1,2 +1,3 @@\n a\n+b\n c\n`);
  // full reverse keeps the new file header (deletes the file)
  const full = buildPatch(f, [{ hunk: 0 }], true)!;
  assert.ok(full.startsWith("diff --git a/n.txt b/n.txt\nnew file mode 100644\n"));
  assert.ok(full.includes("@@ -0,0 +1,3 @@"));
});

const DELFILE = `diff --git a/d.txt b/d.txt
deleted file mode 100644
index 1234567..0000000
--- a/d.txt
+++ /dev/null
@@ -1,3 +0,0 @@
-a
-b
-c
`;

test("deleted file: whole hunk keeps deletion; partial becomes modification", () => {
  const [f] = parseDiff(DELFILE);
  const full = buildPatch(f, [{ hunk: 0 }], false)!;
  assert.ok(full.includes("deleted file mode 100644"));
  assert.ok(full.includes("@@ -1,3 +0,0 @@"));
  const part = buildPatch(f, [{ hunk: 0, lines: new Set([1]) }], false);
  assert.equal(part, `diff --git a/d.txt b/d.txt\n--- a/d.txt\n+++ b/d.txt\n@@ -1,3 +1,2 @@\n a\n-b\n c\n`);
  // reverse (unstage one line of a staged deletion): new side stays empty, so it is still a deletion patch;
  // applied in reverse it recreates the file containing just that line
  const rev = buildPatch(f, [{ hunk: 0, lines: new Set([0]) }], true)!;
  assert.ok(rev.includes("deleted file mode 100644\n"));
  assert.ok(rev.endsWith("+++ /dev/null\n@@ -1,1 +0,0 @@\n-a\n"), rev);
});

test("rename: hunk patch targets the new path, mode lines dropped", () => {
  const [f] = parseDiff(`diff --git a/o.txt b/n.txt
old mode 100644
new mode 100755
similarity index 80%
rename from o.txt
rename to n.txt
index 1..2
--- a/o.txt
+++ b/n.txt
@@ -1,2 +1,2 @@
 x
-a
+b
`);
  const p = buildPatch(f, [{ hunk: 0 }], true);
  assert.equal(p, `diff --git a/n.txt b/n.txt\n--- a/n.txt\n+++ b/n.txt\n@@ -1,2 +1,2 @@\n x\n-a\n+b\n`);
});

test("mode change lines are not included in modification patches", () => {
  const [f] = parseDiff(`diff --git a/r.sh b/r.sh
old mode 100644
new mode 100755
index 1..2
--- a/r.sh
+++ b/r.sh
@@ -1 +1 @@
-a
+b
`);
  const p = buildPatch(f, [{ hunk: 0 }], false)!;
  assert.ok(!p.includes("old mode") && !p.includes("new mode"));
});

const NOEOL = `diff --git a/e.txt b/e.txt
index 1..2 100644
--- a/e.txt
+++ b/e.txt
@@ -1,2 +1,3 @@
 x
-a
\\ No newline at end of file
+a
+b
`;

test("no-newline: whole hunk round-trips the marker", () => {
  const [f] = parseDiff(NOEOL);
  const p = buildPatch(f, [{ hunk: 0 }], false)!;
  assert.ok(p.endsWith("@@ -1,2 +1,3 @@\n x\n-a\n\\ No newline at end of file\n+a\n+b\n"), p);
});

test("no-newline: stage only '+b' forces the newline fix of 'a'", () => {
  const [f] = parseDiff(NOEOL);
  const p = buildPatch(f, [{ hunk: 0, lines: new Set([3]) }], false)!;
  assert.ok(p.endsWith("@@ -1,2 +1,3 @@\n x\n-a\n\\ No newline at end of file\n+a\n+b\n"), p);
});

test("no-newline: stage only the newline fix (-a/+a), drop +b", () => {
  const [f] = parseDiff(NOEOL);
  const p = buildPatch(f, [{ hunk: 0, lines: new Set([1, 2]) }], false)!;
  assert.ok(p.endsWith("@@ -1,2 +1,2 @@\n x\n-a\n\\ No newline at end of file\n+a\n"), p);
});

test("no-newline: reverse '+b' only keeps context marker semantics", () => {
  const [f] = parseDiff(NOEOL);
  // reverse: unselected "-a\" dropped together with its marker, "+a" -> context
  const p = buildPatch(f, [{ hunk: 0, lines: new Set([3]) }], true)!;
  assert.ok(p.endsWith("@@ -1,2 +1,3 @@\n x\n a\n+b\n"), p);
});

test("no-newline on the new side: dropped '+' line drops its marker", () => {
  const [f] = parseDiff(`diff --git a/e b/e
--- a/e
+++ b/e
@@ -1,2 +1,2 @@
 x
-a
+z
\\ No newline at end of file
`);
  // forward, select only "-a": "+z\" dropped (with marker)
  assert.ok(buildPatch(f, [{ hunk: 0, lines: new Set([1]) }], false)!.endsWith("@@ -1,2 +1,1 @@\n x\n-a\n"));
  // reverse, select only "-a": "+z\" becomes context and keeps its marker
  assert.ok(
    buildPatch(f, [{ hunk: 0, lines: new Set([1]) }], true)!.endsWith("@@ -1,3 +1,2 @@\n x\n-a\n z\n\\ No newline at end of file\n"),
  );
});

test("pairing, split rows and word diff", () => {
  const [f] = parseDiff(MOD);
  const ls = f.hunks[0].lines;
  const p = pairLines(ls);
  assert.deepEqual([...p], [-1, 3, 4, 1, 2, -1, -1, -1, -1]);
  assert.deepEqual(splitPairs(ls), [
    { left: 0, right: 0 },
    { left: 1, right: 3 },
    { left: 2, right: 4 },
    { left: -1, right: 5 },
    { left: 6, right: 6 },
    { left: 7, right: 7 },
    { left: 8, right: 8 },
  ]);
  assert.deepEqual(wordDiff("const a = 1;", "const a = 22;"), [
    { start: 10, end: 11 },
    { start: 10, end: 12 },
  ]);
  assert.equal(wordDiff("same", "same"), null);
  assert.equal(wordDiff("abc", "xyz"), null);
  const [g] = parseDiff("--- a/x\n+++ b/x\n@@ -1 +1 @@\n-foo(bar)\n+foo(baz)\n");
  const r = hunkWordRanges(g.hunks[0].lines);
  assert.deepEqual(r.get(0), { start: 6, end: 7 });
  assert.deepEqual(r.get(1), { start: 6, end: 7 });
});

test("sides reconstruction", () => {
  const [f] = parseDiff(MOD);
  const s = buildSides(f.hunks);
  assert.deepEqual(s.oldLines, ["one", "two", "three", "five", "six", "seven", "a", "b", "c", "d"]);
  assert.deepEqual(s.newLines, ["one", "TWO", "THREE", "four", "five", "six", "seven", "a", "c", "d"]);
  assert.deepEqual([...s.oldPos[0]], [0, 1, 2, -1, -1, -1, 3, 4, 5]);
  assert.deepEqual([...s.newPos[1]], [7, -1, 8, 9]);
});

test("visual width and change starts", () => {
  assert.equal(visualWidth("ab\tc"), 5);
  assert.equal(visualWidth("\t"), 4);
  assert.equal(visualWidth("中文a"), 5);
  const types = ["c", "a", "a", "c", "d", "c"];
  assert.deepEqual(changeStarts((i) => types[i] !== "c", types.length), [1, 4]);
});

// combined diffs / conflicts

const CC = `diff --cc src/conflict.txt
index 1111111,2222222..0000000
--- a/src/conflict.txt
+++ b/src/conflict.txt
@@@ -1,3 -1,3 +1,7 @@@
  one
++<<<<<<< HEAD
 +ours
++=======
+ theirs
++>>>>>>> feature
--- removed line that looks like a marker
+++ added line that looks like a marker
  three
`;

test("combined diff (--cc) is skipped without crashing", () => {
  const files = parseDiff(CC);
  assert.equal(files.length, 1);
  const [f] = files;
  assert.equal(f.isCombined, true);
  assert.equal(f.hunks.length, 0);
  assert.equal(f.oldPath, "src/conflict.txt");
  assert.equal(f.newPath, "src/conflict.txt");
  // body lines must not leak into the header
  assert.ok(f.header.every((l) => !l.startsWith("@@@") && !l.includes("marker")));
  assert.equal(buildPatch(f, [{ hunk: 0 }], false), null);
});

test("combined diff followed by a normal file diff", () => {
  const files = parseDiff(CC + MOD);
  assert.equal(files.length, 2);
  assert.equal(files[0].isCombined, true);
  assert.equal(files[1].isCombined, false);
  assert.equal(files[1].newPath, "src/a.go");
  assert.equal(files[1].hunks.length, 2);
});

test("diff --combined and a bare @@@ line do not crash", () => {
  const files = parseDiff("diff --combined x\n@@@ -1 -1 +1 @@@\n- a\n +b\n");
  assert.equal(files.length, 1);
  assert.equal(files[0].isCombined, true);
  assert.equal(files[0].newPath, "x");
  assert.deepEqual(parseDiff("@@@ -1 -1 +1 @@@\n"), []);
});

test("conflictRegions marks ours / base / theirs", () => {
  const lines = [
    "a",
    "<<<<<<< HEAD",
    "ours 1",
    "ours 2",
    "||||||| base",
    "base",
    "=======",
    "theirs",
    ">>>>>>> feature",
    "b",
    "<<<<<<<",
    "x",
    "=======",
    ">>>>>>>",
  ];
  const { parts, starts } = conflictRegions(lines);
  const M = ConflictPart.Marker, O = ConflictPart.Ours, B = ConflictPart.Base, T = ConflictPart.Theirs, N = ConflictPart.None;
  assert.deepEqual([...parts], [N, M, O, O, M, B, M, T, M, N, M, O, M, M]);
  assert.deepEqual(starts, [1, 10]);
});

test("conflictRegions ignores incomplete or marker-like lines", () => {
  const lines = ["<<<<<<<< eight", "<<<<<<< open", "no end", "=======", "c", "======= not closed"];
  const { parts, starts } = conflictRegions(lines);
  assert.deepEqual([...parts], [0, 0, 0, 0, 0, 0]);
  assert.deepEqual(starts, []);
});

// ---- reverse (discard / unstage) selections when the old side lacks a final newline
// HEAD "x\na" (no final newline) -> worktree "x\na\nb\n"; NOEOL is that diff.

test("no-newline: reverse whole hunk keeps the old side's marker", () => {
  const [f] = parseDiff(NOEOL);
  const p = buildPatch(f, [{ hunk: 0 }], true)!;
  assert.ok(p.endsWith("@@ -1,2 +1,3 @@\n x\n-a\n\\ No newline at end of file\n+a\n+b\n"), p);
});

test("no-newline: reverse '-a/+a' pair drops the marker when '+b' stays as context", () => {
  const [f] = parseDiff(NOEOL);
  // regression: keeping the marker made git join "a" and "b" ("x\nab\n")
  const p = buildPatch(f, [{ hunk: 0, lines: new Set([1, 2]) }], true)!;
  assert.ok(p.endsWith("@@ -1,3 +1,3 @@\n x\n-a\n+a\n b\n"), p);
  assert.ok(!p.includes("No newline"), p);
});

test("no-newline: reverse '-a' only drops the marker (context lines follow)", () => {
  const [f] = parseDiff(NOEOL);
  const p = buildPatch(f, [{ hunk: 0, lines: new Set([1]) }], true)!;
  assert.ok(p.endsWith("@@ -1,4 +1,3 @@\n x\n-a\n a\n b\n"), p);
});

test("no-newline: reverse '-a' + '+b' drops the marker ('+a' becomes context)", () => {
  const [f] = parseDiff(NOEOL);
  const p = buildPatch(f, [{ hunk: 0, lines: new Set([1, 3]) }], true)!;
  assert.ok(p.endsWith("@@ -1,3 +1,3 @@\n x\n-a\n a\n+b\n"), p);
});

test("no-newline: reverse keeps the marker only when no old-side line follows", () => {
  const [f] = parseDiff(`diff --git a/e b/e
--- a/e
+++ b/e
@@ -1,2 +1,3 @@
 x
-a
\\ No newline at end of file
+c
+d
`);
  // discard "-a" and "+c": "+d" (unselected) becomes context -> marker must go
  assert.ok(buildPatch(f, [{ hunk: 0, lines: new Set([1, 2]) }], true)!.endsWith("@@ -1,3 +1,3 @@\n x\n-a\n+c\n d\n"));
  // discard everything: nothing on the old side follows "-a"
  assert.ok(buildPatch(f, [{ hunk: 0, lines: new Set([1, 2, 3]) }], true)!.endsWith("\n x\n-a\n\\ No newline at end of file\n+c\n+d\n"));
});

test("quoted marker path with a space: trailing tab after the closing quote is stripped", () => {
  const name = "ünï cödé.txt";
  const q = '"' + [...new TextEncoder().encode(name)].map((b) => (b < 0x80 ? String.fromCharCode(b) : "\\" + b.toString(8))).join("") + '"';
  const qa = q.replace('"', '"a/');
  const qb = q.replace('"', '"b/');
  const [f] = parseDiff(`diff --git ${qa} ${qb}\nindex 1..2 100644\n--- ${qa}\t\n+++ ${qb}\t\n@@ -1 +1 @@\n-a\n+b\n`);
  assert.equal(f.oldPath, name);
  assert.equal(f.newPath, name);
  const [g] = parseDiff(`diff --git ${qa} ${qb}\nnew file mode 100644\nindex 0..2\n--- /dev/null\n+++ ${qb}\t\n@@ -0,0 +1 @@\n+b\n`);
  assert.equal(g.oldPath, null);
  assert.equal(g.newPath, name);
});

test("newSideLine maps hunk lines to working-tree lines", () => {
  const [f] = parseDiff(MOD);
  const [h0, h1] = f.hunks;
  assert.equal(newSideLine(h0, 0), 1); // context
  assert.equal(newSideLine(h0, 1), 2); // deletion -> next new-side line
  assert.equal(newSideLine(h0, 4), 3); // addition
  assert.equal(newSideLine(h1, 1), 22);
  const del = { ...h1, lines: [h1.lines[0], { ...h1.lines[1] }] }; // trailing deletion -> last line before it
  assert.equal(newSideLine(del, 1), 21);
  const [d] = parseDiff(DELFILE);
  assert.equal(newSideLine(d.hunks[0], 0), 1); // nothing on the new side
});

test("hiddenAbove counts the unchanged lines between hunks", () => {
  const hunks = [
    { oldStart: 1, oldCount: 4, newStart: 1 },
    { oldStart: 20, oldCount: 7, newStart: 21 },
    { oldStart: 27, oldCount: 3, newStart: 28 },
  ];
  assert.equal(hiddenAbove(hunks, 0), 0, "first hunk starts at line 1");
  assert.equal(hiddenAbove(hunks, 1), 15, "lines 5..19");
  assert.equal(hiddenAbove(hunks, 2), 0, "adjacent hunks");
  assert.equal(hiddenAbove([{ oldStart: 40, oldCount: 7, newStart: 42 }], 0), 39);
  assert.equal(hiddenAbove([{ oldStart: 0, oldCount: 0, newStart: 1 }], 0), 0, "new file");
  assert.equal(hiddenAbove(hunks, 9), 0);
});
