import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  VALID_CATEGORIES,
  VALID_DIFFICULTIES,
  VALID_HARD_PATTERNS,
  VALID_TIERS,
  aggregateMetrics,
  checkRegression,
  evaluateQueryResult,
  summarizeQueryResults,
  validateCorpus,
} from "../bench/lib.mjs";

const CORPUS_PATH = path.resolve("bench/corpus.json");
const BASELINE_PATH = path.resolve("bench/baseline.json");
const RUNNER_PATH = path.resolve("bench/run.mjs");

function makeModeEntry({
  mode = "bm25-only",
  status = "verified",
  testRecallAt5 = 1.0,
  testRecallAt5Sum = 25.0,
  testMrr = 0.96,
  testMrrSum = 24.0,
  testCount = 25,
  tuneRecallAt5 = 0.96,
  tuneRecallAt5Sum = 24.0,
  tuneMrr = 0.94,
  tuneMrrSum = 23.5,
  tuneCount = 25,
} = {}) {
  return {
    mode,
    status,
    retrievalMode: mode === "hybrid" ? "hybrid-onnx-bm25" : "lexical-bm25-graph",
    splits: {
      overall: {
        queryCount: tuneCount + testCount,
        recallAt1: 0.9,
        recallAt3: 0.95,
        recallAt5: (tuneRecallAt5Sum + testRecallAt5Sum) / (tuneCount + testCount),
        recallAt5Sum: tuneRecallAt5Sum + testRecallAt5Sum,
        mrr: (tuneMrrSum + testMrrSum) / (tuneCount + testCount),
        mrrSum: tuneMrrSum + testMrrSum,
        avgTokensUsed: 1000,
        p95TokensUsed: 1180,
        forbiddenHitsAt5: 0,
      },
      tune: {
        queryCount: tuneCount,
        recallAt1: 0.9,
        recallAt3: 0.95,
        recallAt5: tuneRecallAt5,
        recallAt5Sum: tuneRecallAt5Sum,
        mrr: tuneMrr,
        mrrSum: tuneMrrSum,
        avgTokensUsed: 1000,
        p95TokensUsed: 1180,
        forbiddenHitsAt5: 0,
      },
      test: {
        queryCount: testCount,
        recallAt1: 0.9,
        recallAt3: 0.95,
        recallAt5: testRecallAt5,
        recallAt5Sum: testRecallAt5Sum,
        mrr: testMrr,
        mrrSum: testMrrSum,
        avgTokensUsed: 1000,
        p95TokensUsed: 1180,
        forbiddenHitsAt5: 0,
      },
    },
  };
}

test("Evaluation corpus meets Phase 2A schema, split, tier, category, noise, and stale-link requirements", () => {
  const corpus = JSON.parse(fs.readFileSync(CORPUS_PATH, "utf8"));
  const errors = validateCorpus(corpus);
  assert.deepEqual(errors, []);

  assert.equal(corpus.corpusVersion, 3);
  assert.equal(corpus.queries.length, 78);

  const tuneIds = new Set(corpus.queries.filter((q) => q.split === "tune").map((q) => q.id));
  const testIds = new Set(corpus.queries.filter((q) => q.split === "test").map((q) => q.id));
  assert.equal(tuneIds.size, 39);
  assert.equal(testIds.size, 39);
  for (const id of tuneIds) {
    assert.equal(testIds.has(id), false, `Query '${id}' must not belong to both tune and test splits`);
  }

  const tiers = new Set(corpus.memories.map((m) => m.tier));
  for (const tier of VALID_TIERS) {
    assert.equal(tiers.has(tier), true, `Corpus must include tier '${tier}'`);
  }

  const standardQueries = corpus.queries.filter((q) => (q.difficulty ?? "standard") === "standard");
  const hardQueries = corpus.queries.filter((q) => q.difficulty === "hard");
  assert.equal(standardQueries.length, 50);
  assert.equal(hardQueries.length, 28);

  for (const category of VALID_CATEGORIES) {
    const tuneCount = standardQueries.filter((q) => q.split === "tune" && q.category === category).length;
    const testCount = standardQueries.filter((q) => q.split === "test" && q.category === category).length;
    assert.equal(tuneCount, 5, `Expected 5 standard tune queries in category '${category}'`);
    assert.equal(testCount, 5, `Expected 5 standard test queries in category '${category}'`);
  }

  const expectedHardCounts = {
    paraphrase: 3,
    distractor: 3,
    two_hop: 6,
    case_collision: 2,
  };
  for (const pattern of VALID_HARD_PATTERNS) {
    const tuneCount = hardQueries.filter((q) => q.split === "tune" && q.hardPattern === pattern).length;
    const testCount = hardQueries.filter((q) => q.split === "test" && q.hardPattern === pattern).length;
    assert.equal(tuneCount, expectedHardCounts[pattern], `Expected ${expectedHardCounts[pattern]} hard tune queries for pattern '${pattern}'`);
    assert.equal(testCount, expectedHardCounts[pattern], `Expected ${expectedHardCounts[pattern]} hard test queries for pattern '${pattern}'`);
  }

  for (const noiseTerm of ["LangChain", "DevOps", "WebSocket", "OpenAI", "CircleCI"]) {
    assert.equal(
      corpus.knownNoiseTerms.includes(noiseTerm),
      true,
      `knownNoiseTerms must include '${noiseTerm}'`
    );
    assert.equal(
      corpus.memories.some((m) => m.content.includes(noiseTerm)),
      true,
      `At least one memory must contain noise term '${noiseTerm}'`
    );
  }

  const liveFiles = new Set(corpus.workspaceFiles);
  const staleMemories = corpus.memories.filter((m) => Array.isArray(m.meta?.staleFiles) && m.meta.staleFiles.length > 0);
  assert.ok(staleMemories.length >= 5, `Expected >= 5 stale-link memories, got ${staleMemories.length}`);
  for (const mem of staleMemories) {
    for (const stalePath of mem.meta.staleFiles) {
      assert.equal(liveFiles.has(stalePath), false, `Stale file '${stalePath}' must not exist in workspaceFiles`);
    }
  }

  const conflictQueries = corpus.queries.filter((q) => q.category === "conflict_supersede");
  assert.ok(conflictQueries.every((q) => Array.isArray(q.forbiddenKeys) && q.forbiddenKeys.length > 0));
});

test("Baseline file records verified bm25-only and hybrid schemas", () => {
  const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, "utf8"));
  assert.equal(baseline.schemaVersion, 1);
  assert.equal(baseline.corpusVersion, 3);
  for (const mode of ["bm25-only", "hybrid"]) {
    const entry = baseline.modes[mode];
    assert.equal(entry?.status, "verified", `${mode} baseline must be verified`);
    assert.equal(entry?.splits?.overall?.queryCount, 78);
    assert.equal(entry?.splits?.tune?.queryCount, 39);
    assert.equal(entry?.splits?.test?.queryCount, 39);
    assert.equal(entry?.byDifficulty?.standard?.overall?.queryCount, 50);
    assert.equal(entry?.byDifficulty?.hard?.overall?.queryCount, 28);
    assert.equal(entry?.byDifficulty?.hard?.tune?.queryCount, 14);
    assert.equal(entry?.byDifficulty?.hard?.test?.queryCount, 14);
    assert.equal(entry?.byDifficulty?.hard?.byPattern?.two_hop?.overall?.queryCount, 12);
    assert.equal(entry?.byDifficulty?.hard?.byPattern?.case_collision?.overall?.queryCount, 4);
    assert.ok(entry?.splits?.overall?.avgMs > 0, `${mode} baseline must record avgMs`);
    assert.ok(entry?.splits?.overall?.p95Ms >= entry?.splits?.overall?.avgMs, `${mode} p95Ms must be >= avgMs`);
    assert.ok(entry?.corpusStats?.symbolEntitiesPerMemory > 0);
    assert.ok(entry?.corpusStats?.autoExtractedSymbolsPerMemory > 0);
    assert.ok(entry?.corpusStats?.knownNoiseSymbolsPerMemory > 0);
  }
});

test("summarizeQueryResults separates standard and hard difficulty subsets and patterns while checkRegression gates on full test split", () => {
  const records = [
    evaluateQueryResult(
      { id: "s1", split: "tune", category: "general", expectedKeys: ["k1"] },
      ["k1"],
      100
    ),
    evaluateQueryResult(
      { id: "s2", split: "test", category: "general", expectedKeys: ["k2"] },
      ["k2"],
      120
    ),
    evaluateQueryResult(
      { id: "h1", split: "tune", category: "general", difficulty: "hard", hardPattern: "paraphrase", expectedKeys: ["k3"] },
      ["x", "k3"],
      140
    ),
    evaluateQueryResult(
      { id: "h2", split: "test", category: "file_symbol", difficulty: "hard", hardPattern: "two_hop", expectedKeys: ["k4"] },
      ["x", "y", "z"],
      160
    ),
  ];

  const { splits, byDifficulty } = summarizeQueryResults(records);
  assert.deepEqual(Object.keys(byDifficulty).sort(), [...VALID_DIFFICULTIES].sort());
  assert.equal(splits.overall.queryCount, 4);
  assert.equal(byDifficulty.standard.overall.queryCount, 2);
  assert.equal(byDifficulty.standard.test.recallAt5, 1);
  assert.equal(byDifficulty.hard.overall.queryCount, 2);
  assert.equal(byDifficulty.hard.tune.queryCount, 1);
  assert.equal(byDifficulty.hard.test.queryCount, 1);
  assert.equal(byDifficulty.hard.test.recallAt5, 0);
  assert.equal(byDifficulty.hard.byPattern.paraphrase.overall.recallAt5, 1);
  assert.equal(byDifficulty.hard.byPattern.two_hop.test.recallAt5, 0);

  // Informative hard:test summary is attached without overriding the authoritative full test split gate.
  const base = makeModeEntry({ testCount: 40, testRecallAt5: 0.95, testRecallAt5Sum: 38, testMrr: 0.9, testMrrSum: 36 });
  base.byDifficulty = { hard: { test: { queryCount: 9, recallAt1: 0.5, recallAt5: 0.8, mrr: 0.6 } } };
  const curr = makeModeEntry({ testCount: 40, testRecallAt5: 0.95, testRecallAt5Sum: 38, testMrr: 0.9, testMrrSum: 36 });
  curr.byDifficulty = { hard: { test: { queryCount: 9, recallAt1: 0.3, recallAt5: 0.4, mrr: 0.3 } } };

  const outcome = checkRegression("bm25-only", curr, base);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.hardTest?.queryCount, 9);
  assert.equal(outcome.hardTest?.recallAt5.baseline, 0.8);
  assert.equal(outcome.hardTest?.recallAt5.current, 0.4);
});

test("Metric computation computes exact recall@k, MRR, average tokens, p95 tokens, and forbidden hits", () => {
  const q1 = { id: "a", split: "test", category: "general", expectedKeys: ["k1", "k2"], forbiddenKeys: ["bad"] };
  const q2 = { id: "b", split: "test", category: "general", expectedKeys: ["k3"], forbiddenKeys: ["old"] };
  const q3 = { id: "c", split: "test", category: "general", expectedKeys: ["k4"] };

  const r1 = evaluateQueryResult(q1, ["x", "k1", "y", "k2", "bad"], 100, 12.5);
  const r2 = evaluateQueryResult(q2, ["k3", "z"], 200, 4.25);
  const r3 = evaluateQueryResult(q3, ["m1", "m2", "m3", "m4", "m5", "k4"], 400, 28.75);

  assert.equal(r1.recallAt1, 0);
  assert.equal(r1.recallAt3, 0.5);
  assert.equal(r1.recallAt5, 1);
  assert.equal(r1.reciprocalRank, 0.5);
  assert.equal(r1.latencyMs, 12.5);
  assert.equal(r1.forbiddenHitAt5, true);

  assert.equal(r2.recallAt1, 1);
  assert.equal(r2.reciprocalRank, 1);
  assert.equal(r2.forbiddenHitAt5, false);

  assert.equal(r3.recallAt5, 0);
  assert.equal(r3.reciprocalRank, 1 / 6);

  const agg = aggregateMetrics([r1, r2, r3]);
  assert.equal(agg.queryCount, 3);
  assert.equal(agg.recallAt1, 0.333333);
  assert.equal(agg.recallAt3, 0.5);
  assert.equal(agg.recallAt5, 0.666667);
  assert.equal(agg.avgTokensUsed, 233.33);
  assert.equal(agg.p95TokensUsed, 400);
  assert.equal(agg.avgMs, 15.17);
  assert.equal(agg.p95Ms, 28.75);
  assert.equal(agg.forbiddenHitsAt5, 1);
});

test("Regression threshold passes equal metrics and small <=5% / <2-query fluctuations", () => {
  const baseline = makeModeEntry({
    testRecallAt5: 22 / 25,
    testRecallAt5Sum: 22,
    testMrr: 22 / 25,
    testMrrSum: 22,
  });

  const equalRes = checkRegression("bm25-only", baseline, baseline);
  assert.equal(equalRes.ok, true);
  assert.deepEqual(equalRes.reasons, []);

  // 1-query dip from 22 -> 21 on N=25 is 4.55% (<=5%) and 1 query (<2): tolerated.
  const minorDip = makeModeEntry({
    testRecallAt5: 21 / 25,
    testRecallAt5Sum: 21,
    testMrr: 21 / 25,
    testMrrSum: 21,
  });
  const minorRes = checkRegression("bm25-only", minorDip, baseline);
  assert.equal(minorRes.ok, true);
});

test("Regression threshold fails on >5% relative drop OR >=2 query drop on test split only", () => {
  // Case 1: relative drop > 5% with only 1 query lost (15 -> 14 on N=25: 6.67% > 5%).
  const relBase = makeModeEntry({
    testRecallAt5: 15 / 25,
    testRecallAt5Sum: 15,
    testMrr: 0.9,
    testMrrSum: 22.5,
  });
  const relCurr = makeModeEntry({
    testRecallAt5: 14 / 25,
    testRecallAt5Sum: 14,
    testMrr: 0.9,
    testMrrSum: 22.5,
  });
  const relRes = checkRegression("bm25-only", relCurr, relBase);
  assert.equal(relRes.ok, false);
  assert.match(relRes.reasons.join("\n"), /recallAt5/);
  assert.match(relRes.reasons.join("\n"), /> 5%/);

  // Case 2: absolute drop >= 2 queries even when relative drop <= 5% (50 -> 48 on N=50: 4% <= 5%, drop = 2).
  const absBase = makeModeEntry({
    testCount: 50,
    testRecallAt5: 1.0,
    testRecallAt5Sum: 50,
    testMrr: 1.0,
    testMrrSum: 50,
  });
  const absCurr = makeModeEntry({
    testCount: 50,
    testRecallAt5: 48 / 50,
    testRecallAt5Sum: 48,
    testMrr: 1.0,
    testMrrSum: 50,
  });
  const absRes = checkRegression("bm25-only", absCurr, absBase);
  assert.equal(absRes.ok, false);
  assert.match(absRes.reasons.join("\n"), /query drop 2 >= 2/);

  // Case 3: MRR regression > 5% fails even when recall@5 is unchanged.
  const mrrCurr = makeModeEntry({
    testRecallAt5: 1.0,
    testRecallAt5Sum: 25,
    testMrr: 0.88,
    testMrrSum: 22,
  });
  const mrrBase = makeModeEntry({
    testRecallAt5: 1.0,
    testRecallAt5Sum: 25,
    testMrr: 0.96,
    testMrrSum: 24,
  });
  const mrrRes = checkRegression("bm25-only", mrrCurr, mrrBase);
  assert.equal(mrrRes.ok, false);
  assert.match(mrrRes.reasons.join("\n"), /test\.mrr regressed/);

  // Case 4: Large drop confined to `tune` split does NOT fail the CI gate.
  const tuneDropCurr = makeModeEntry({
    testRecallAt5: 1.0,
    testRecallAt5Sum: 25,
    testMrr: 0.96,
    testMrrSum: 24,
    tuneRecallAt5: 0.4,
    tuneRecallAt5Sum: 10,
    tuneMrr: 0.3,
    tuneMrrSum: 7.5,
  });
  const tuneDropRes = checkRegression("bm25-only", tuneDropCurr, mrrBase);
  assert.equal(tuneDropRes.ok, true);
});

test("CLI --from-report --check exits 0 when passing and non-zero when regressing", (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "rex-bench-gate-test-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const baseFile = path.join(tempDir, "baseline.json");
  const okReportFile = path.join(tempDir, "ok-report.json");
  const badReportFile = path.join(tempDir, "bad-report.json");

  const baseEntry = makeModeEntry({
    testRecallAt5: 1.0,
    testRecallAt5Sum: 25,
    testMrr: 0.96,
    testMrrSum: 24,
  });
  const badEntry = makeModeEntry({
    testRecallAt5: 22 / 25,
    testRecallAt5Sum: 22,
    testMrr: 0.96,
    testMrrSum: 24,
  });

  fs.writeFileSync(
    baseFile,
    JSON.stringify({ schemaVersion: 1, corpusVersion: 1, modes: { "bm25-only": baseEntry } }),
    "utf8"
  );
  fs.writeFileSync(
    okReportFile,
    JSON.stringify({ schemaVersion: 1, corpusVersion: 1, modes: { "bm25-only": baseEntry } }),
    "utf8"
  );
  fs.writeFileSync(
    badReportFile,
    JSON.stringify({ schemaVersion: 1, corpusVersion: 1, modes: { "bm25-only": badEntry } }),
    "utf8"
  );

  const passRun = spawnSync(
    process.execPath,
    [RUNNER_PATH, "--from-report", okReportFile, "--check", baseFile],
    { encoding: "utf8" }
  );
  assert.equal(passRun.status, 0, passRun.stderr);
  assert.match(passRun.stdout, /REGRESSION CHECK \[bm25-only\]: PASS/);

  const failRun = spawnSync(
    process.execPath,
    [RUNNER_PATH, "--from-report", badReportFile, "--check", baseFile],
    { encoding: "utf8" }
  );
  assert.equal(failRun.status, 1);
  assert.match(failRun.stderr, /REGRESSION CHECK \[bm25-only\]: FAIL/);
  assert.match(failRun.stderr, /test\.recallAt5 regressed/);
});
