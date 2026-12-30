import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { delay, fact, fixture, registerSourceModules, tempWorkspace } from "./helpers.mjs";
registerSourceModules();
test("Two MCP processes deduplicate concurrent writes and serialize same-topic revisions", async (t) => {
  const { db, store, connect } = await fixture(t);
  const second = await connect();
  await second.run("memory_status");
  const entry = fact("Concurrent fact");
  const [[a], [b]] = await Promise.all([store(entry), second.store(entry)]);
  assert.equal(a.id, b.id);
  assert.deepEqual([a.action, b.action].sort(), ["deduplicated", "inserted"]);
  assert.equal(db.prepare("SELECT count(*) n FROM memories WHERE status='active'").get().n, 1);
  const revision = (s) => fact(s, { topic_key: "revision" });
  await Promise.all([store(revision("Revision A")), second.store(revision("Revision B"))]);
  assert.equal(db.prepare("SELECT count(*) n FROM memories WHERE status='active' AND topic_key='revision'").get().n, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM memories WHERE status='superseded'").get().n, 1);
});

test("Hot results expire at the earliest item TTL without a write or prune", async (t) => {
  const { store, run, db, row } = await fixture(t);
  const [old] = await store(fact("Temporary sentinel"), fact("Permanent sentinel"));
  const until = Date.now() + 500;
  db.prepare("UPDATE memories SET expires_at=? WHERE id=?").run(new Date(until).toISOString(), old.id);
  const query = () => run("memory_retrieve", { query: "sentinel" });
  assert.equal((await query()).items.length, 2);
  assert.equal((await query()).cacheHit, true);
  await delay(Math.max(0, until - Date.now() + 15));
  const fresh = await query();
  assert.equal(fresh.cacheHit, false);
  assert.deepEqual(fresh.items.map((i) => i.content), ["Permanent sentinel"]);
  assert.equal(row(old.id).status, "active");
});

test("A full pool waits for leases and eviction clears version state and write counters", async (t) => {
  const { loadConfig } = await import("../src/config/env.ts");
  const { MemoryPipelineOrchestrator } = await import("../src/pipeline/orchestrator.ts");
  const root = tempWorkspace(t);
  const config = { ...loadConfig(), reposDir: path.join(root, "data"), maxActiveRepos: 1, embeddingMode: "bm25-only" };
  const pipeline = new MemoryPipelineOrchestrator(config);
  const a = pipeline.repoResolver.resolve(path.join(root, "a"));
  const b = pipeline.repoResolver.resolve(path.join(root, "b"));
  const pool = pipeline.storagePool;
  const query = () => pipeline.retrieve({ projectPath: a.canonicalRoot, query: "sentinel", maxTokens: 500 });
  try {
    await pipeline.storeBatch({ projectPath: a.canonicalRoot, entries: [fact("Cached sentinel")] });
    await query();
    assert.equal((await query()).cacheHit, true);
    let entered = false;
    const gate = Promise.withResolvers();
    const held = pool.withAdapter(a, async (adapter) => {
      await gate.promise;
      assert.equal(adapter.getStats().countsByTier.semantic, 1);
      return adapter.connectionGeneration;
    });
    const queued = pool.withAdapter(b, () => { entered = true; });
    await delay(10);
    gate.resolve();
    assert.equal(entered, false);
    const generation = await held;
    await queued;
    assert.equal(entered, true);
    assert.equal(pipeline.hotCache.getStats().entries, 0);
    assert.equal(pipeline.hotCache.versionMap.has(a.repoId), false);
    assert.equal(pipeline.writeCounters.has(a.repoId), false);
    await pool.withAdapter(a, (adapter) => assert.ok(adapter.connectionGeneration > generation));
    assert.equal((await query()).cacheHit, false);
  } finally {
    await pipeline.shutdown();
  }
});

test("A concurrent commit during candidate selection prevents cache insertion", async (t) => {
  const { retrieveMemoriesTwoStage } = await import("../src/pipeline/stage6-retrieve.ts");
  const { HotMemoryCache } = await import("../src/storage/hot-cache.ts");
  const { SqliteStorageAdapter } = await import("../src/storage/sqlite/sqlite-adapter.ts");
  const { db, store, status } = await fixture(t);
  const [target] = await store(fact("Sentinel"));
  const adapter = new SqliteStorageAdapter({ ...status, embeddingDims: 384, busyTimeoutMs: 5000, cacheSizeKib: 2000 });
  const cache = new HotMemoryCache();
  const provider = { isReady: () => false, tryEmbedNonBlocking: async () => null };
  const read = adapter.getMemoriesByIds.bind(adapter);
  adapter.getMemoriesByIds = (ids) => {
    const rows = read(ids);
    db.prepare("UPDATE memories SET status='archived' WHERE id=?").run(target.id);
    return rows;
  };
  try {
    const query = () => retrieveMemoriesTwoStage({ query: "sentinel", maxTokens: 500 }, adapter, provider, cache);
    await query();
    assert.equal(cache.getStats().entries, 0);
    assert.deepEqual((await query()).items, []);
  } finally {
    adapter.close();
  }
});

