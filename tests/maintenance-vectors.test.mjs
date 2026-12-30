import assert from "node:assert/strict";
import test from "node:test";
import { fact, fixture, registerSourceModules } from "./helpers.mjs";
registerSourceModules();
test("Expired records disappear from active queries, overview and dedup", async (t) => {
  const { store, run, db, client, row } = await fixture(t);
  const entry = fact("Expired sentinel");
  const [old] = await store(entry);
  db.prepare("UPDATE memories SET expires_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", old.id);
  const overview = await client.readResource({ uri: "memory://current/overview" });
  assert.deepEqual(JSON.parse(overview.contents[0].text).semantic, []);
  assert.equal((await run("memory_status")).countsByTier.semantic, 0);
  assert.deepEqual((await run("memory_retrieve", { query: "sentinel" })).items, []);
  const [fresh] = await store(entry);
  assert.equal(fresh.action, "inserted");
  assert.notEqual(fresh.id, old.id);
  assert.equal(row(old.id).status, "archived");
  assert.equal(row(fresh.id).status, "active");
});

test("Backfill finishing after supersede cannot restore a stale vector", async (t) => {
  const { SqliteStorageAdapter } = await import("../src/storage/sqlite/sqlite-adapter.ts");
  const { backfillPendingEmbeddings } = await import("../src/pipeline/stage5-prune.ts");
  const { status, store, row } = await fixture(t);
  const [old] = await store(fact("Pending embedding"));
  const adapter = new SqliteStorageAdapter({
    ...status, embeddingDims: 384, busyTimeoutMs: 5000, cacheSizeKib: 2000,
  });
  try {
    assert.equal(adapter.getStats().sqliteVecEnabled, true);
    const vector = new Float32Array(384);
    vector[0] = 1;
    const count = await backfillPendingEmbeddings(adapter, {
      isReady: () => true,
      async tryEmbedNonBlocking() {
        await store(fact("Replacement", { supersedes_ids: [old.id] }));
        return vector;
      },
    });
    assert.equal(count, 0);
    assert.equal(row(old.id).status, "superseded");
    assert.equal(row(old.id).embedding_blob, null);
    const [pending] = adapter.listPendingEmbeddings(1);
    assert.equal(adapter.updateEmbedding(pending.id, vector), true);
    assert.equal(adapter.updateEmbedding(pending.id, vector), false);
    assert.deepEqual(adapter.searchVector(vector, { limit: 10, includeHistory: true }).map((r) => r.memoryId), [pending.id]);
    assert.equal(row(pending.id).embedding_status, "ready");
  } finally {
    adapter.close();
  }
});

test("A failed vector batch restores the prior active row and its KNN index", async (t) => {
  const { SqliteStorageAdapter } = await import("../src/storage/sqlite/sqlite-adapter.ts");
  const { MemoryPipelineOrchestrator } = await import("../src/pipeline/orchestrator.ts");
  const { loadConfig } = await import("../src/config/env.ts");
  const { status, db, row } = await fixture(t);
  const adapter = new SqliteStorageAdapter({
    ...status, embeddingDims: 384, busyTimeoutMs: 5000, cacheSizeKib: 2000,
  });
  const vector = new Float32Array(384);
  vector[0] = 1;
  const pipeline = new MemoryPipelineOrchestrator({ ...loadConfig(), autoPruneWriteInterval: 25 }, {
    repoResolver: { resolve: () => status },
    storagePool: { withAdapter: (_, use) => use(adapter), closeAll: () => adapter.close() },
    embeddingProvider: {
      isReady: () => true,
      tryEmbedNonBlocking: async () => vector,
      dispose: async () => {},
    },
  });
  try {
    const original = await pipeline.storeBatch({ entries: [fact("Original")] });
    const id = original.stored[0].id;
    db.exec(`CREATE TRIGGER reject_vector BEFORE INSERT ON memory_audit_log
      WHEN (SELECT content FROM memories WHERE id = NEW.memory_id) = 'Fail vector'
      BEGIN SELECT RAISE(ABORT,'rollback vector'); END`);
    await assert.rejects(pipeline.storeBatch({
      entries: [fact("Alternative", { supersedesIds: [id] }), fact("Fail vector")],
    }), /rollback vector/);
    assert.equal(row(id).status, "active");
    assert.equal(db.prepare("SELECT count(*) n FROM memories").get().n, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM memories_fts").get().n, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM memory_edges").get().n, 0);
    assert.deepEqual(adapter.searchVector(vector, { limit: 10 }).map((r) => r.memoryId), [id]);
  } finally {
    await pipeline.shutdown();
  }
});

test("Prune rolls back metadata on errors and invalidates committed work before failed backfill", async (t) => {
  const { SqliteStorageAdapter } = await import("../src/storage/sqlite/sqlite-adapter.ts");
  const { runPruneAndMaintenanceStage } = await import("../src/pipeline/stage5-prune.ts");
  const { db, store, status, row } = await fixture(t);
  const [expired, stale] = await store(fact("Expired"), fact("Stale", { tier: "episodic" }), fact("Pending"));
  const adapter = new SqliteStorageAdapter({ ...status, embeddingDims: 384, busyTimeoutMs: 5000, cacheSizeKib: 2000 });
  const old = "2001-01-01T00:00:00.000Z";
  db.prepare("UPDATE memories SET expires_at=? WHERE id=?").run(old, expired.id);
  db.prepare("UPDATE memories SET updated_at=? WHERE id=?").run(old, stale.id);
  db.exec(`CREATE TRIGGER block_decay BEFORE UPDATE OF status ON memories
    WHEN OLD.content = 'Stale' BEGIN SELECT RAISE(ABORT,'decay failed'); END`);
  let invalidations = 0;
  const prune = () => runPruneAndMaintenanceStage(adapter, {
    isReady: () => true,
    async tryEmbedNonBlocking() { throw new Error("backfill failed"); },
  }, { invalidateRepo: () => invalidations++ }, { strategy: "aggressive", dryRun: false });
  try {
    await assert.rejects(prune(), /decay failed/);
    assert.equal(row(expired.id).status, "active");
    assert.equal(invalidations, 0);
    db.exec("DROP TRIGGER block_decay");
    await assert.rejects(prune(), /backfill failed/);
    assert.equal(row(expired.id).status, "archived");
    assert.equal(row(stale.id).status, "archived");
    assert.equal(invalidations, 1);
  } finally {
    adapter.close();
  }
});

