import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { legacyProject, registerSourceModules, session, tempRoot } from "./helpers.mjs";

registerSourceModules();

const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

const directoryState = (dir) =>
  Object.fromEntries(
    fs.readdirSync(dir).sort().map((name) => {
      const full = path.join(dir, name);
      const st = fs.lstatSync(full);
      if (st.isDirectory()) return [name, directoryState(full)];
      if (name.endsWith("-shm")) return [name, st.size];
      return [name, sha256(full)];
    })
  );

function makeProject(t) {
  const root = tempRoot(t, "rex-integrity-check-");
  const project = path.join(root, "proj");
  fs.mkdirSync(project, { recursive: true });
  return { root, project, dataDir: path.join(root, "data") };
}

function runCli(args, env = {}) {
  return spawnSync(process.execPath, [path.resolve("dist/index.js"), ...args], {
    env: { ...process.env, REX_EMBEDDING_MODE: "bm25-only", ...env },
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
  });
}

test("check_integrity reports healthy DBs cleanly, stays read-only on v3 and legacy v0.1.1 DBs, and keeps flag-off output byte-identical", async (t) => {
  // 1. Uninitialized repository
  const uninit = makeProject(t);
  const { result: uninitStatus } = await session({ REX_MEMORY_DIR: uninit.dataDir }, ({ call }) =>
    call("memory_status", { project_path: uninit.project, check_integrity: true })
  );
  assert.equal(uninitStatus.status, "not_initialized");
  assert.equal("integrity" in uninitStatus, false);
  assert.deepEqual(fs.readdirSync(uninit.root).sort(), ["proj"]);

  // 2. Legacy v0.1.1 database: read-only check passes without migrating or creating side files
  const legacy = await legacyProject(t, "v0.1.1-memory-384.sql");
  const legacyDir = path.dirname(legacy.dbPath);
  const legacyDirBefore = directoryState(legacyDir);
  const { result: legacyStatus } = await session({ REX_MEMORY_DIR: legacy.dataDir }, ({ call }) =>
    call("memory_status", { project_path: legacy.project, check_integrity: true })
  );
  assert.equal(legacyStatus.schemaVersion, 2);
  assert.equal(legacyStatus.migrationPending, true);
  assert.equal(legacyStatus.integrity.ok, true);
  assert.equal(legacyStatus.integrity.sqliteIntegrity.ok, true);
  assert.equal(legacyStatus.integrity.ftsIndex.ok, true);
  assert.deepEqual(directoryState(legacyDir), legacyDirBefore);

  // 3. Schema v3 database: byte-identical when omitted/false, structured report when true, zero file mutation
  const { project, dataDir } = makeProject(t);
  let dbPath = "";
  await session({ REX_MEMORY_DIR: dataDir }, async ({ call }) => {
    await call("memory_store", {
      project_path: project,
      entries: [
        {
          content: "Architecture rule verifying SQLite, FTS5, and entity graph integrity.",
          tier: "semantic",
          topic_key: "storage.integrity",
          file_paths: ["src/storage/sqlite/sqlite-adapter.ts"],
          symbols: ["SqliteStorageAdapter"],
          source_authority: "verified_code",
        },
      ],
    });
    dbPath = (await call("memory_status", { project_path: project })).dbPath;
  });

  const dbDir = path.dirname(dbPath);
  const dbDirBefore = directoryState(dbDir);
  const hashBefore = sha256(dbPath);

  const { result: calls } = await session({ REX_MEMORY_DIR: dataDir }, async ({ client }) => {
    const omittedRaw = await client.callTool({ name: "memory_status", arguments: { project_path: project } });
    const falseRaw = await client.callTool({
      name: "memory_status",
      arguments: { project_path: project, check_integrity: false },
    });
    const trueRaw = await client.callTool({
      name: "memory_status",
      arguments: { project_path: project, check_integrity: true },
    });
    return {
      omittedText: omittedRaw.content[0].text,
      falseText: falseRaw.content[0].text,
      trueJson: JSON.parse(trueRaw.content[0].text),
    };
  });

  assert.equal(calls.omittedText, calls.falseText);
  assert.equal("integrity" in JSON.parse(calls.omittedText), false);
  assert.deepEqual(calls.trueJson.integrity, {
    ok: true,
    sqliteIntegrity: { ok: true, messages: ["ok"] },
    foreignKeys: { ok: true, violations: 0 },
    ftsIndex: {
      ok: true,
      tablePresent: true,
      missingRows: 0,
      orphanRows: 0,
      contentMismatches: 0,
    },
    orphans: {
      memoryEntities: 0,
      memoryEdges: 0,
      supersededBy: 0,
    },
  });

  assert.equal(sha256(dbPath), hashBefore);
  assert.deepEqual(directoryState(dbDir), dbDirBefore);
});

test("check_integrity detects FK violations, orphan entity/edge links, broken superseded_by pointers, and FTS5 row/content drift", async (t) => {
  const { project, dataDir } = makeProject(t);
  let dbPath = "";
  let mem1Id = "";
  let mem2Id = "";

  await session({ REX_MEMORY_DIR: dataDir }, async ({ call }) => {
    const stored = await call("memory_store", {
      project_path: project,
      entries: [
        {
          content: "First baseline memory for orphan and FTS drift detection.",
          tier: "semantic",
          file_paths: ["src/a.ts"],
          symbols: ["SymbolAlpha"],
        },
        {
          content: "Second baseline memory whose FTS entry will be deleted.",
          tier: "episodic",
          file_paths: ["src/b.ts"],
          symbols: ["SymbolBeta"],
        },
      ],
    });
    mem1Id = stored.stored[0].id;
    mem2Id = stored.stored[1].id;
    dbPath = (await call("memory_status", { project_path: project })).dbPath;
  });

  // Inject anomalies with foreign_keys temporarily OFF
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA foreign_keys = OFF;");
    const entRow = db.prepare("SELECT id FROM entities LIMIT 1").get();
    const validEntId = String(entRow.id);

    // 2 orphan memory_entities (missing memory_id & missing entity_id -> also 2 FK violations)
    db.prepare(
      "INSERT INTO memory_entities (memory_id, entity_id, relation_type) VALUES ('mem_ghost_missing', ?, 'MENTIONS_SYMBOL')"
    ).run(validEntId);
    db.prepare(
      "INSERT INTO memory_entities (memory_id, entity_id, relation_type) VALUES (?, 'ent_ghost_missing', 'MODIFIES_FILE')"
    ).run(mem1Id);

    // 1 orphan memory_edges row
    db.prepare(
      "INSERT INTO memory_edges (source_id, target_id, edge_type, created_at) VALUES (?, 'mem_ghost_target', 'SUPERSEDES', '2027-01-01T00:00:00.000Z')"
    ).run(mem1Id);

    // 1 broken superseded_by reference
    db.prepare("UPDATE memories SET superseded_by = 'mem_ghost_superseded' WHERE id = ?").run(mem1Id);

    // FTS5 drift: 1 missing row (delete mem2), 1 orphan row (insert ghost), 1 content mismatch (edit mem1)
    db.prepare("DELETE FROM memories_fts WHERE memory_id = ?").run(mem2Id);
    db.prepare(
      "INSERT INTO memories_fts (memory_id, topic_key, symbols_text, file_paths_text, tags_text, content) VALUES ('mem_fts_orphan', '', '', '', '', 'orphan fts text')"
    ).run();
    db.prepare("UPDATE memories_fts SET content = 'tampered drifted fts content' WHERE memory_id = ?").run(
      mem1Id
    );
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  } finally {
    db.close();
  }

  const hashBefore = sha256(dbPath);
  const { result: status } = await session({ REX_MEMORY_DIR: dataDir }, ({ call }) =>
    call("memory_status", { project_path: project, check_integrity: true })
  );

  assert.equal(status.integrity.ok, false);
  assert.equal(status.integrity.sqliteIntegrity.ok, true);
  assert.equal(status.integrity.foreignKeys.ok, false);
  assert.equal(status.integrity.foreignKeys.violations, 2);
  assert.equal(status.integrity.orphans.memoryEntities, 2);
  assert.equal(status.integrity.orphans.memoryEdges, 1);
  assert.equal(status.integrity.orphans.supersededBy, 1);
  assert.equal(status.integrity.ftsIndex.ok, false);
  assert.equal(status.integrity.ftsIndex.missingRows, 1);
  assert.equal(status.integrity.ftsIndex.orphanRows, 1);
  assert.equal(status.integrity.ftsIndex.contentMismatches, 1);
  assert.equal(sha256(dbPath), hashBefore);

  // CLI --check-integrity exits non-zero (1) when integrity fails and prints structured JSON
  const cliFail = runCli(["--check-integrity", "--project", project], { REX_MEMORY_DIR: dataDir });
  assert.equal(cliFail.status, 1);
  const cliReport = JSON.parse(cliFail.stdout);
  assert.equal(cliReport.ok, false);
  assert.equal(cliReport.orphans.memoryEdges, 1);
});

test("check_integrity detects SQLite B-tree index page corruption read-only without mutating the database", async (t) => {
  const { project, dataDir } = makeProject(t);
  let dbPath = "";

  await session({ REX_MEMORY_DIR: dataDir }, async ({ call }) => {
    const entries = [];
    for (let i = 0; i < 20; i++) {
      entries.push({
        content: `Memory entry #${i} generating audit log index entries for B-tree page corruption test.`,
        tier: "episodic",
      });
    }
    await call("memory_store", { project_path: project, entries });
    dbPath = (await call("memory_status", { project_path: project })).dbPath;
  });

  // Checkpoint WAL and locate rootpage of idx_audit_memory_id so we corrupt an index B-tree page
  let pageSize = 4096;
  let rootPage = 0;
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    pageSize = Number(db.prepare("PRAGMA page_size").get().page_size);
    rootPage = Number(
      db.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'idx_audit_memory_id'").get().rootpage
    );
  } finally {
    db.close();
  }
  assert.ok(rootPage > 1);

  const buf = fs.readFileSync(dbPath);
  const pageOffset = (rootPage - 1) * pageSize;
  // Overwrite B-tree page header & cell pointers with invalid bytes (0xFF)
  buf.fill(0xff, pageOffset, pageOffset + 128);
  fs.writeFileSync(dbPath, buf);

  const corruptHash = sha256(dbPath);

  const { result: status } = await session({ REX_MEMORY_DIR: dataDir }, ({ call }) =>
    call("memory_status", { project_path: project, check_integrity: true })
  );

  assert.equal(status.integrity.ok, false);
  assert.equal(status.integrity.sqliteIntegrity.ok, false);
  assert.ok(status.integrity.sqliteIntegrity.messages.length >= 1);
  assert.notEqual(status.integrity.sqliteIntegrity.messages[0], "ok");
  assert.equal(sha256(dbPath), corruptHash, "read-only integrity check must not mutate corrupted DB");
});

test("FTS reconciliation scales to 5000 rows and counts duplicate orphan rows separately", async (t) => {
  const { fixture } = await import("./helpers.mjs");
  const { db, run, status } = await fixture(t);
  db.prepare(`
    WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n < 5000)
    INSERT INTO memories (id, repo_id, tier, status, content, content_hash, token_count,
      source_authority, created_at, updated_at)
    SELECT 'mem_' || n, ?, 'semantic', 'active', 'sample ' || n, 'hash' || n, 2,
      'agent_inferred', datetime('now'), datetime('now') FROM seq
  `).run(status.repoId);
  db.exec(`
    INSERT INTO memories_fts(memory_id, content) SELECT id, content FROM memories WHERE id != 'mem_1';
    INSERT INTO memories_fts(memory_id, content) VALUES ('mem_bad','a'), ('mem_bad','b'), ('mem_2','wrong');
  `);
  const start = performance.now();
  const { integrity } = await run("memory_status", { check_integrity: true });
  const elapsed = performance.now() - start;
  assert.equal(integrity.ftsIndex.missingRows, 1);
  assert.equal(integrity.ftsIndex.orphanRows, 2);
  assert.equal(integrity.ftsIndex.contentMismatches, 1);
  assert.ok(elapsed < 2000, "FTS check exceeded 2 s: " + elapsed);
});
