import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fixture, legacyProject, openDatabase, registerSourceModules, session, tempRoot } from "./helpers.mjs";

registerSourceModules();

const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
// Every file in a directory with its hash, so a created, removed or changed file shows up. The -shm file is
// shared memory that every reader of a live WAL database updates (read marks), so only its size is compared.
const directoryState = (dir) =>
  Object.fromEntries(fs.readdirSync(dir).sort().map((name) => [
    name,
    name.endsWith("-shm") ? fs.statSync(path.join(dir, name)).size : sha256(path.join(dir, name)),
  ]));

function newProject(t) {
  const root = tempRoot(t);
  const project = path.join(root, "proj");
  fs.mkdirSync(project);
  return { root, project, dataDir: path.join(root, "data") };
}

test("memory_status on a repository without a database reports not_initialized and creates nothing", async (t) => {
  const { root, project, dataDir } = newProject(t);
  const { result: status } = await session({ REX_MEMORY_DIR: dataDir }, ({ call }) =>
    call("memory_status", { project_path: project }));

  assert.equal(status.status, "not_initialized");
  assert.match(status.repoId, /^proj_/);
  assert.equal(status.dbPath, path.join(dataDir, "repos", status.repoId, "memory.db"));
  assert.equal(status.embeddingEngine.configuredMode, "bm25-only");
  assert.equal(status.embeddingEngine.dimensions, 384);
  assert.ok(!("notice" in status));
  assert.deepEqual(fs.readdirSync(root).sort(), ["proj"], "neither the data directory nor any database exists");
});

test("memory_prune with dry_run on a repository without a database reports not_initialized and creates nothing", async (t) => {
  const { root, project, dataDir } = newProject(t);
  const { result } = await session({ REX_MEMORY_DIR: dataDir }, async ({ call }) => ({
    standard: await call("memory_prune", { project_path: project, dry_run: true }),
    aggressive: await call("memory_prune", { project_path: project, dry_run: true, strategy: "aggressive" }),
  }));

  for (const [strategy, prune] of Object.entries(result)) {
    assert.equal(prune.status, "not_initialized", strategy);
    assert.equal(prune.dryRun, true);
    assert.equal(prune.expiredArchived + prune.duplicatesMerged + prune.decayedArchived, 0);
    assert.deepEqual(prune.consolidationCandidates, []);
  }
  assert.deepEqual(fs.readdirSync(root).sort(), ["proj"]);
});

test("memory_status on a v0.1.1 database reports the pending migration and changes no file", async (t) => {
  const { project, dataDir, dbPath } = await legacyProject(t, "v0.1.1-memory-384.sql");
  const dir = path.dirname(dbPath);
  const before = directoryState(dir);

  const { result } = await session({ REX_MEMORY_DIR: dataDir }, async ({ call }) => ({
    status: await call("memory_status", { project_path: project }),
    dry: await call("memory_prune", { project_path: project, dry_run: true, strategy: "aggressive" }),
  }));

  assert.equal(result.status.schemaVersion, 2);
  assert.equal(result.status.migrationPending, true);
  assert.ok(!("status" in result.status), "an existing database is not reported as not_initialized");
  assert.equal(result.status.embeddingEngine.indexStatus, "ok");
  assert.ok(Object.values(result.status.countsByTier).reduce((a, b) => a + b, 0) > 0);
  assert.equal(result.dry.dryRun, true);
  assert.deepEqual(directoryState(dir), before, "no file is created, removed or changed");
});

test("memory_status on a schema 3 database changes no file and adds no schema fields", async (t) => {
  const { project, dataDir } = newProject(t);
  const env = { REX_MEMORY_DIR: dataDir };
  const created = await session(env, async ({ call }) => {
    await call("memory_store", { project_path: project, entries: [{ content: "Status must not write", tier: "semantic" }] });
    return call("memory_status", { project_path: project });
  });
  const dir = path.dirname(created.result.dbPath);
  const before = directoryState(dir);

  const { result } = await session(env, async ({ call }) => ({
    status: await call("memory_status", { project_path: project }),
    dry: await call("memory_prune", { project_path: project, dry_run: true, strategy: "prepare_consolidation" }),
  }));

  assert.equal(result.status.countsByTier.semantic, 1);
  assert.ok(!("schemaVersion" in result.status) && !("migrationPending" in result.status));
  assert.ok(!("notice" in result.status));
  assert.deepEqual(directoryState(dir), before);
});

test("A dry run reports exactly what the real prune then does, and changes nothing itself", async (t) => {
  const { db, run, store, status } = await fixture(t);
  const old = "2001-01-01T00:00:00.000Z";
  const [keepSemantic, expiredA, expiredB, staleA, staleB, freshEpisodic, touchedStale] = await store(
    { content: "Keep semantic", tier: "semantic" },
    { content: "Expired A", tier: "semantic" },
    { content: "Expired B", tier: "working" },
    { content: "Stale episodic A", tier: "episodic" },
    { content: "Stale episodic B", tier: "episodic" },
    { content: "Fresh episodic", tier: "episodic" },
    { content: "Stale but read", tier: "episodic" },
  );
  db.prepare("UPDATE memories SET expires_at = ? WHERE id IN (?, ?)").run(old, expiredA.id, expiredB.id);
  db.prepare("UPDATE memories SET updated_at = ? WHERE id IN (?, ?, ?)").run(old, staleA.id, staleB.id, touchedStale.id);
  db.prepare("UPDATE memories SET access_count = 5 WHERE id = ?").run(touchedStale.id);

  const dir = path.dirname(status.dbPath);
  const rows = () => db.prepare("SELECT id, status, access_count, updated_at, expires_at FROM memories ORDER BY id").all()
    .map((r) => ({ ...r }));
  const audit = () => Number(db.prepare("SELECT COUNT(*) AS n FROM memory_audit_log").get().n);
  const filesBefore = directoryState(dir);
  const rowsBefore = rows();
  const auditBefore = audit();

  const dry = await run("memory_prune", { dry_run: true, strategy: "aggressive" });

  assert.equal(dry.dryRun, true);
  assert.deepEqual(
    [dry.expiredArchived, dry.duplicatesMerged, dry.decayedArchived],
    [2, 0, 2],
    "the dry run finds both expired rows and both stale, unread episodic rows",
  );
  assert.deepEqual(rows(), rowsBefore, "no row changed");
  assert.equal(audit(), auditBefore, "no audit entry was written");
  assert.deepEqual(directoryState(dir), filesBefore, "no file changed");

  const real = await run("memory_prune", { dry_run: false, strategy: "aggressive" });

  assert.equal(real.dryRun, false);
  assert.deepEqual(
    [real.expiredArchived, real.duplicatesMerged, real.decayedArchived],
    [dry.expiredArchived, dry.duplicatesMerged, dry.decayedArchived],
    "the real prune does what the dry run reported",
  );
  const archived = new Set(rows().filter((r) => r.status === "archived").map((r) => r.id));
  assert.deepEqual(archived, new Set([expiredA.id, expiredB.id, staleA.id, staleB.id]));
  for (const survivor of [keepSemantic, freshEpisodic, touchedStale]) {
    assert.ok(!archived.has(survivor.id), `${survivor.id} survives`);
  }
});

test("A dry run still lists consolidation candidates without writing", async (t) => {
  const { db, run, store, status } = await fixture(t);
  await store(
    { content: "Busy timeout one", tier: "episodic", topic_key: "bug.busy" },
    { content: "Busy timeout two", tier: "episodic", topic_key: "bug.busy-b" },
    { content: "Busy timeout three", tier: "episodic", topic_key: "bug.busy-c" },
  );
  db.exec("UPDATE memories SET topic_key = 'bug.busy'");
  const dir = path.dirname(status.dbPath);
  const before = directoryState(dir);

  const dry = await run("memory_prune", { dry_run: true, strategy: "prepare_consolidation" });

  assert.equal(dry.consolidationCandidates.length, 1);
  assert.equal(dry.consolidationCandidates[0].episodicIds.length, 3);
  assert.deepEqual(directoryState(dir), before);
});

test("memory_status next to a running writer reports live data and creates no file", async (t) => {
  const { run, store, status, connect } = await fixture(t);
  const dir = path.dirname(status.dbPath);
  await store({ content: "Written by the first window", tier: "semantic" });
  const before = Object.keys(directoryState(dir));

  const second = await connect();
  const seen = await second.run("memory_status");
  await store({ content: "Written after the second window opened", tier: "semantic" });
  const later = await second.run("memory_status");

  assert.equal(seen.countsByTier.semantic, 1);
  assert.equal(later.countsByTier.semantic, 2, "each status call reads current data");
  assert.deepEqual(Object.keys(directoryState(dir)), before);
  assert.equal((await run("memory_status")).countsByTier.semantic, 2);
});

test("memory_status after the first real call matches a new database", async (t) => {
  const { project, dataDir } = newProject(t);
  const { result: status } = await session({ REX_MEMORY_DIR: dataDir }, async ({ call }) => {
    assert.equal((await call("memory_status", { project_path: project })).status, "not_initialized");
    await openDatabase(call, project);
    return call("memory_status", { project_path: project });
  });

  assert.ok(!("status" in status));
  assert.equal(status.embeddingEngine.indexStatus, "ok");
  assert.equal(status.sqliteVecEnabled, true);
  assert.ok(fs.existsSync(status.dbPath));
});
