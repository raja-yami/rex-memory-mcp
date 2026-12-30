import assert from "node:assert/strict";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fact, fixture, registerSourceModules, tempWorkspace } from "./helpers.mjs";
registerSourceModules();
test("SQL failure on entry two rolls back the first entry, FTS, graph and audit", async (t) => {
  const { db, fail, store } = await fixture(t);
  db.exec(`CREATE TRIGGER reject_second BEFORE INSERT ON memory_audit_log
    WHEN (SELECT content FROM memories WHERE id = NEW.memory_id) = 'Second'
    BEGIN SELECT RAISE(ABORT,'second failed'); END`);
  await fail("memory_store", { entries: [fact("First", { file_paths: ["src/test.ts"] }), fact("Second")] }, /second failed/);
  for (const table of ["memories", "memories_fts", "entities", "memory_entities", "memory_edges", "memory_audit_log"]) {
    assert.equal(db.prepare("SELECT count(*) n FROM " + table).get().n, 0, table);
  }
  assert.equal((await store(fact("First")))[0].action, "inserted");
});

test("Legacy active duplicates are repaired before creating the partial unique index", async (t) => {
  const { db, store, connect, row } = await fixture(t);
  const [weak, strong] = await store(fact("Old copy"), fact("Preferred copy", { source_authority: "user_explicit" }));
  db.exec("DROP INDEX idx_active_hash");
  db.prepare("UPDATE memories SET content_hash = ? WHERE id = ?").run(row(strong.id).content_hash, weak.id);
  const next = await connect();
  await next.run("memory_retrieve", { query: "copy" });
  assert.equal(row(weak.id).status, "archived");
  assert.equal(row(strong.id).status, "active");
  assert.throws(() => db.prepare("UPDATE memories SET status='active' WHERE id=?").run(weak.id), /UNIQUE/);
});

test("Schema v2 recovers missing FTS from all records including history", async (t) => {
  const { db, store, connect, client } = await fixture(t);
  await store(fact("Sentinel legacy", { topic_key: "arch" }), fact("Sentinel current", { topic_key: "arch" }));
  await client.close();
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 3);
  db.exec("DROP TABLE memories_fts");
  const next = await connect();
  const result = await next.run("memory_retrieve", { query: "sentinel", include_history: true });
  assert.equal(result.items.length, 2);
  assert.equal(db.prepare("SELECT count(*) n FROM memories_fts").get().n, 2);
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 3);
});

test("SQLite initialization closes its handle on extension lockdown or core DDL failure", async (t) => {
  const { SqliteStorageAdapter } = await import("../src/storage/sqlite/sqlite-adapter.ts");
  const root = tempWorkspace(t);
  const options = {
    repoId: "init", canonicalRoot: root, dbPath: path.join(root, "memory.db"),
    embeddingDims: 384, busyTimeoutMs: 5000, cacheSizeKib: 2000,
  };
  const raw = new DatabaseSync(options.dbPath);
  raw.exec("CREATE TABLE memories (id TEXT)");
  raw.close();
  const close = t.mock.method(DatabaseSync.prototype, "close");
  const lock = t.mock.method(DatabaseSync.prototype, "enableLoadExtension", () => {
    throw new Error("lockdown failed");
  });
  assert.throws(() => new SqliteStorageAdapter(options), /lockdown failed/);
  assert.equal(close.mock.callCount(), 1);
  lock.mock.restore();
  assert.throws(() => new SqliteStorageAdapter(options), /no such column/);
  assert.equal(close.mock.callCount(), 2);
});

