import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { legacyProject, openDatabase, registerSourceModules, session, snapshotAll, tempRoot } from "./helpers.mjs";

registerSourceModules();

const { SqliteStorageAdapter } = await import("../src/storage/sqlite/sqlite-adapter.ts");
const { RepoResolver } = await import("../src/core/repo-resolver.ts");

const DEFAULT_MODEL = "Xenova/all-MiniLM-L6-v2";

const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
// Every file in the repository directory, with its hash. Detects created, removed and changed files.
function directoryState(dir) {
  return Object.fromEntries(fs.readdirSync(dir).sort().map((name) => [name, sha256(path.join(dir, name))]));
}

// snapshotAll opens the database read-only, which creates -shm and -wal next to a WAL database. Snapshot a
// copy so the directory under test is never touched by the check itself.
function snapshotCopy(dbPath) {
  const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), "rex-snapshot-"));
  try {
    const copy = path.join(copyDir, "memory.db");
    fs.copyFileSync(dbPath, copy);
    return snapshotAll(copy);
  } finally {
    fs.rmSync(copyDir, { recursive: true, force: true });
  }
}

function openReadOnly(dbPath, project, overrides = {}) {
  const { repoId, canonicalRoot } = new RepoResolver().resolve(project);
  return new SqliteStorageAdapter({
    repoId, canonicalRoot, dbPath, embeddingDims: 384, embeddingModel: DEFAULT_MODEL,
    busyTimeoutMs: 1000, cacheSizeKib: 2000, readOnly: true, ...overrides,
  });
}

// Everything an inspection call reads, so the tests prove the paths behind them do not write.
function inspect(adapter) {
  return {
    stats: adapter.getStats(),
    index: adapter.getEmbeddingIndexState(),
    schema: adapter.getSchemaInfo(),
    prune: adapter.pruneMetadata(true, true),
    clusters: adapter.findEpisodicConsolidationClusters(3),
    dataVersion: adapter.getDataVersion(),
  };
}

test("A read-only open of a missing database throws and creates no file or directory", (t) => {
  const root = tempRoot(t);
  const project = path.join(root, "proj");
  fs.mkdirSync(project);
  const dbPath = path.join(root, "data", "repos", "abc", "memory.db");

  assert.throws(() => openReadOnly(dbPath, project), /No database exists/);
  assert.equal(fs.existsSync(path.join(root, "data")), false, "no directory is created");
});

test("A read-only open of a v0.1.1 database reads it without migrating and leaves every file as it was", async (t) => {
  const { project, dbPath } = await legacyProject(t, "v0.1.1-memory-384.sql");
  const dir = path.dirname(dbPath);
  const before = directoryState(dir);
  assert.deepEqual(Object.keys(before), ["memory.db"], "no WAL side files exist, so the immutable path is used");
  const snapshot = snapshotCopy(dbPath);
  assert.equal(snapshot.userVersion, 2);

  const adapter = openReadOnly(dbPath, project);
  let seen;
  try {
    assert.equal(adapter.readOnly, true);
    assert.equal(adapter.isInitialized(), true);
    seen = inspect(adapter);
    assert.throws(() => adapter.writeBatch(() => undefined), /read-only/);
    assert.throws(() => adapter.transitionStatuses(["x"], "archived"), /read-only/);
  } finally {
    adapter.close();
  }

  assert.deepEqual(seen.schema, { schemaVersion: 2, migrationPending: true });
  const counted = Object.values(seen.stats.countsByTier).reduce((a, b) => a + b, 0) + seen.stats.supersededCount + seen.stats.archivedCount;
  assert.ok(counted > 0);
  assert.equal(counted, snapshot.tables.memories.length, "counts cover every legacy row");
  assert.deepEqual(seen.index, { status: "ok", indexDimensions: 384, indexModel: DEFAULT_MODEL });
  assert.deepEqual(directoryState(dir), before, "the directory and every file hash are unchanged");
  assert.deepEqual(snapshotCopy(dbPath), snapshot, "tables, objects and user_version are unchanged");
  assert.equal(readUserVersion(dbPath), 2);
});

test("An unmigrated 768-dimension database reports its real index state from the vector table definition", async (t) => {
  const { project, dbPath } = await legacyProject(t, "v0.1.1-memory-768.sql");
  const dir = path.dirname(dbPath);
  const before = directoryState(dir);

  const matching = openReadOnly(dbPath, project, { embeddingDims: 768 });
  const wrong = openReadOnly(dbPath, project, { embeddingDims: 384 });
  try {
    assert.deepEqual(matching.getEmbeddingIndexState(), { status: "ok", indexDimensions: 768, indexModel: DEFAULT_MODEL });
    assert.deepEqual(wrong.getEmbeddingIndexState(), { status: "mismatch_dims", indexDimensions: 768, indexModel: DEFAULT_MODEL });
  } finally {
    matching.close();
    wrong.close();
  }
  assert.deepEqual(directoryState(dir), before);
});

test("A read-only open of a schema 3 database changes nothing and sees no migration", async (t) => {
  const root = tempRoot(t);
  const project = path.join(root, "proj");
  fs.mkdirSync(project);
  const env = { REX_MEMORY_DIR: path.join(root, "data") };
  const { result } = await session(env, async ({ call }) => {
    await call("memory_store", { project_path: project, entries: [{ content: "Schema three fixture memory", tier: "semantic" }] });
    return call("memory_status", { project_path: project });
  });
  const dbPath = result.dbPath;
  const dir = path.dirname(dbPath);
  const before = directoryState(dir);
  assert.deepEqual(Object.keys(before), ["memory.db"], "no WAL side files exist, so the immutable path is used");
  const snapshot = snapshotCopy(dbPath);

  const adapter = openReadOnly(dbPath, project);
  let seen;
  try {
    seen = inspect(adapter);
  } finally {
    adapter.close();
  }

  assert.deepEqual(seen.schema, { schemaVersion: 4, migrationPending: false });
  assert.equal(seen.stats.countsByTier.semantic, 1);
  assert.equal(seen.index.status, "ok");
  assert.deepEqual(directoryState(dir), before);
  assert.deepEqual(snapshotCopy(dbPath), snapshot);
});

test("A read-only open next to a live writer reads committed WAL data and creates no new file", async (t) => {
  const root = tempRoot(t);
  const project = path.join(root, "proj");
  fs.mkdirSync(project);
  const { result } = await session({ REX_MEMORY_DIR: path.join(root, "data") }, async ({ call }) => {
    await openDatabase(call, project);
    return call("memory_status", { project_path: project });
  });
  const dbPath = result.dbPath;
  const dir = path.dirname(dbPath);
  const { repoId } = new RepoResolver().resolve(project);

  // Another process keeps the database open in WAL mode and has a committed row that is not checkpointed.
  const writer = new DatabaseSync(dbPath);
  try {
    writer.exec("PRAGMA journal_mode = WAL");
    const now = new Date().toISOString();
    writer.prepare(
      `INSERT INTO memories (id, repo_id, tier, content, content_hash, token_count, created_at, updated_at)
       VALUES ('live-1', ?, 'semantic', 'written by the live writer', 'hash-live-1', 5, ?, ?)`
    ).run(repoId, now, now);
    const before = directoryState(dir);
    assert.ok("memory.db-wal" in before && "memory.db-shm" in before, "the live writer owns the side files");

    const adapter = openReadOnly(dbPath, project);
    try {
      assert.equal(adapter.getStats().countsByTier.semantic, 1, "the uncheckpointed row is visible");
    } finally {
      adapter.close();
    }
    assert.deepEqual(Object.keys(directoryState(dir)), Object.keys(before), "no file is created or removed");
    assert.equal(sha256(dbPath), before["memory.db"], "memory.db is unchanged");
  } finally {
    writer.close();
  }
});

test("A database file without Rex tables is reported as not initialized", (t) => {
  const root = tempRoot(t);
  const project = path.join(root, "proj");
  fs.mkdirSync(project);
  const dbPath = path.join(root, "empty.db");
  fs.writeFileSync(dbPath, "");

  const adapter = openReadOnly(dbPath, project);
  try {
    assert.equal(adapter.isInitialized(), false);
  } finally {
    adapter.close();
  }
  assert.equal(fs.statSync(dbPath).size, 0);
  assert.deepEqual(fs.readdirSync(root).sort(), ["empty.db", "proj"]);
});

function readUserVersion(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return Number(db.prepare("PRAGMA user_version").get().user_version);
  } finally {
    db.close();
  }
}
