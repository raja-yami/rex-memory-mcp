import assert from "node:assert/strict";
import test from "node:test";
import { fact, fixture, registerSourceModules } from "./helpers.mjs";

registerSourceModules();

test("Adapter ignores vectors on mismatch, keeps stored vectors, and resumes when the config matches again", async (t) => {
  const { SqliteStorageAdapter } = await import("../src/storage/sqlite/sqlite-adapter.ts");
  const { ingestMemoryEntry } = await import("../src/pipeline/stage1-ingestion.ts");
  const { classifyMemoryEvent } = await import("../src/pipeline/stage2-classify.ts");
  const { status, store, row, db } = await fixture(t);
  const [seed] = await store(fact("Seeded memory about the storage driver"));
  const open = (extra) => new SqliteStorageAdapter({
    ...status, embeddingDims: 384, busyTimeoutMs: 5000, cacheSizeKib: 2000, ...extra,
  });
  const unit = (dims, index = 0) => {
    const vec = new Float32Array(dims);
    vec[index] = 1;
    return vec;
  };
  // vec0 rows are counted through the shadow table because this connection has no extension.
  const vecCount = () => Number(db.prepare("SELECT COUNT(*) AS n FROM memories_vec_rowids").get().n);

  const ok = open();
  assert.deepEqual(ok.getEmbeddingIndexState(), {
    status: "ok", indexDimensions: 384, indexModel: "Xenova/all-MiniLM-L6-v2",
  });
  assert.equal(ok.updateEmbedding(seed.id, unit(384)), true);
  ok.close();
  assert.equal(vecCount(), 1);

  const candidate = (content) => classifyMemoryEvent(ingestMemoryEntry(
    { content, tier: "semantic", sourceAuthority: "agent_inferred" },
    { repoId: status.repoId, canonicalRoot: status.canonicalRoot },
  ));

  for (const [label, extra, expected] of [
    ["dims", { embeddingDims: 768 }, "mismatch_dims"],
    ["model", { embeddingModel: "example/other-model" }, "mismatch_model"],
  ]) {
    const adapter = open(extra);
    try {
      const dims = extra.embeddingDims ?? 384;
      const state = adapter.getEmbeddingIndexState();
      assert.equal(state.status, expected, label);
      assert.equal(state.indexDimensions, 384, `${label}: reports the real index dimension`);
      assert.equal(state.indexModel, "Xenova/all-MiniLM-L6-v2", `${label}: reports the real index model`);
      assert.deepEqual(adapter.searchVector(unit(dims), { limit: 5 }), [], `${label}: no vector hits`);
      const written = adapter.persistAtomic({
        id: `mem_${label}_new`, candidate: candidate(`Stored while ${label} mismatched`),
        vector: unit(dims), supersedeIds: [], conflictWithIds: [],
      });
      assert.equal(written.embeddingStatus, "pending", `${label}: vector is deferred, not written`);
      assert.equal(row(written.id).embedding_blob, null);
      assert.equal(vecCount(), 1, `${label}: vector index unchanged`);
      assert.deepEqual(adapter.listPendingEmbeddings(10), [], `${label}: backfill is paused`);
      assert.equal(adapter.updateEmbedding(written.id, unit(dims)), false);
      db.prepare("DELETE FROM memories WHERE id = ?").run(written.id);
      db.prepare("DELETE FROM memories_fts WHERE memory_id = ?").run(written.id);
    } finally {
      adapter.close();
    }
  }

  const again = open();
  try {
    assert.equal(again.getEmbeddingIndexState().status, "ok");
    assert.deepEqual(again.searchVector(unit(384), { limit: 5 }).map((hit) => hit.memoryId), [seed.id]);
  } finally {
    again.close();
  }
});
