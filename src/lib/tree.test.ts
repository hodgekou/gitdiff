import test from "node:test";
import assert from "node:assert/strict";
import { dirGroupOrder, treeOrder } from "./tree.ts";

const paths = ["src/b.ts", "README.md", "src/a/x.ts", "docs/guide.md", "src/a.ts", "a/b/c/d.go"];

test("treeOrder lists files the way the file tree shows them", () => {
  assert.deepEqual(treeOrder(paths, (p) => p), ["a/b/c/d.go", "docs/guide.md", "src/a/x.ts", "src/a.ts", "src/b.ts", "README.md"]);
});

test("dirGroupOrder groups by folder, keeping the order inside a folder", () => {
  assert.deepEqual(dirGroupOrder(paths, (p) => p), ["README.md", "a/b/c/d.go", "docs/guide.md", "src/b.ts", "src/a.ts", "src/a/x.ts"]);
});
