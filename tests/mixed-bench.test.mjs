import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { validateCorpus } from "../bench/lib.mjs";

test("mixed benchmark has disjoint targets and three language groups in each split", () => {
  const corpus = JSON.parse(fs.readFileSync("bench/mixed.json", "utf8"));
  assert.deepEqual(validateCorpus(corpus), []);
  const seen = new Set();
  for (const split of ["tune", "test"]) {
    const rows = corpus.queries.filter(q => q.split === split);
    assert.deepEqual([...new Set(rows.map(q => q.language))].sort(), ["en", "id", "mixed"]);
    for (const row of rows) {
      assert.equal(seen.has(row.expectedKeys[0]), false);
      seen.add(row.expectedKeys[0]);
    }
  }
  const baseline = JSON.parse(fs.readFileSync("bench/baseline.json", "utf8"));
  assert.equal(baseline.corpusVersion, 3);
  for (const mode of ["bm25-only", "default", "multilingual-e5-small"]) {
    const result = baseline.mixed.profiles[mode];
    assert.equal(result.status, "verified");
    assert.equal(result.splits.test.queryCount, corpus.queries.filter(q => q.split === "test").length);
  }
});
