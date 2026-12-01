import test from "node:test";
import assert from "node:assert/strict";
import {
  analyzePrFiles,
  classifyFile,
  cycleChip,
  DEFAULT_PR_FILTER_CONFIG,
  DEFAULT_PR_FILTER_RULES,
  initialFilterState,
  matchesPrFilter,
  sanitizePrFilterConfig,
} from "./prFilter.ts";

test("classifyFile detects mock, test, generated, config, docs, and source files", () => {
  assert.deepEqual(classifyFile("internal/search/mocks/mock_ranker.go"), { role: "mock", ext: ".go" });
  assert.deepEqual(classifyFile("internal/search/ranker.mock"), { role: "mock", ext: ".mock" });
  assert.deepEqual(classifyFile("internal/search/ranker_test.go"), { role: "test", ext: ".go" });
  assert.deepEqual(classifyFile("scripts/test_gen_corpus.py"), { role: "test", ext: ".py" });
  assert.deepEqual(classifyFile("web/src/highlight.spec.ts"), { role: "test", ext: ".ts" });
  assert.deepEqual(classifyFile("api/search/v1/search.pb.go"), { role: "generated", ext: ".go" });
  assert.deepEqual(classifyFile("internal/server/wire_gen.go"), { role: "generated", ext: ".go" });
  assert.deepEqual(classifyFile("configs/search.yaml"), { role: "config", ext: ".yaml" });
  assert.deepEqual(classifyFile("docs/search/fuzzy.md"), { role: "docs", ext: ".md" });
  assert.deepEqual(classifyFile("internal/search/domain/ranker.go"), { role: "source", ext: ".go" });
  assert.deepEqual(classifyFile("scripts/gen_corpus.py"), { role: "source", ext: ".py" });
});

test("analyzePrFiles counts roles and sorts extensions by frequency", () => {
  const paths = [
    "internal/a.go",
    "internal/a_test.go",
    "internal/mocks/mock_a.go",
    "scripts/run.py",
    "README.md",
  ];
  const s = analyzePrFiles(paths, DEFAULT_PR_FILTER_RULES);
  assert.equal(s.roleCounts.source, 2);
  assert.equal(s.roleCounts.test, 1);
  assert.equal(s.roleCounts.mock, 1);
  assert.equal(s.roleCounts.docs, 1);
  assert.equal(s.extCounts[0].ext, ".go");
  assert.equal(s.extCounts[0].count, 3);
});

test("cycleChip cycles neutral -> include -> exclude -> neutral", () => {
  let map = cycleChip<string>({}, ".go");
  assert.equal(map[".go"], 1);
  map = cycleChip(map, ".go");
  assert.equal(map[".go"], -1);
  map = cycleChip(map, ".go");
  assert.equal(map[".go"], undefined);
});

test("matchesPrFilter evaluates role, extension, and glob (including negation)", () => {
  const f1 = { role: { mock: -1 as const, test: -1 as const }, ext: { ".go": 1 as const }, glob: "" };
  assert.equal(matchesPrFilter("internal/a.go", f1), true);
  assert.equal(matchesPrFilter("internal/a_test.go", f1), false);
  assert.equal(matchesPrFilter("internal/mocks/mock_a.go", f1), false);
  assert.equal(matchesPrFilter("scripts/run.py", f1), false);

  const f2 = { role: {}, ext: {}, glob: "internal/** !*.pb.go" };
  assert.equal(matchesPrFilter("internal/search/ranker.go", f2), true);
  assert.equal(matchesPrFilter("internal/api/search.pb.go", f2), false);
  assert.equal(matchesPrFilter("scripts/run.py", f2), false);
});

test("sanitizePrFilterConfig handles malformed data and initialFilterState seeds exclusions", () => {
  const clean = sanitizePrFilterConfig({
    excludeRoles: ["mock", "invalid_role", "mock", "generated"],
    excludeGlob: "!vendor/**",
    rules: { mock: "*.mock" },
  });
  assert.deepEqual(clean.excludeRoles, ["mock", "generated"]);
  assert.equal(clean.excludeGlob, "!vendor/**");
  assert.equal(clean.rules.mock, "*.mock");
  assert.equal(clean.rules.test, DEFAULT_PR_FILTER_RULES.test);

  const st = initialFilterState(clean);
  assert.deepEqual(st.role, { mock: -1, generated: -1 });
  assert.equal(st.glob, "!vendor/**");

  assert.deepEqual(sanitizePrFilterConfig(null), DEFAULT_PR_FILTER_CONFIG);
});
