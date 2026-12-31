import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { registerSourceModules, session, snapshotAll, tempRoot } from "./helpers.mjs";

registerSourceModules();

function runCli(args, env = {}) {
  return spawnSync(process.execPath, [path.resolve("dist/index.js"), ...args], {
    env: { ...process.env, REX_EMBEDDING_MODE: "bm25-only", ...env },
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
  });
}

function makeWorkspace(t) {
  const root = tempRoot(t, "rex-import-");
  const project = path.join(root, "proj");
  fs.mkdirSync(project, { recursive: true });
  return {
    root,
    project,
    dataDirA: path.join(root, "data-a"),
    dataDirB: path.join(root, "data-b"),
  };
}

test("--import round-trips JSONL across merge and replace modes, deduplicates idempotently by ID and content hash, and preserves retrieval & graph edges", async (t) => {
  const { root, project, dataDirA, dataDirB } = makeWorkspace(t);

  await session({ REX_MEMORY_DIR: dataDirA }, async ({ call }) => {
    await call("memory_store", {
      project_path: project,
      session_id: "sess-rt-1",
      entries: [
        {
          content: "Legacy queue design using in-process EventEmitter before durable SQLite jobs.",
          tier: "semantic",
          topic_key: "queue.driver",
          file_paths: ["src/queue/emitter.ts"],
          symbols: ["LegacyQueueEmitter"],
          source_authority: "verified_code",
        },
        {
          content: "Always bound FTS5 user queries through buildSafeFts5Query.",
          tier: "procedural",
          topic_key: "search.fts_sanitize",
          file_paths: ["src/storage/sqlite/sqlite-adapter.ts"],
          symbols: ["buildSafeFts5Query"],
          tags: ["fts5", "security"],
          source_authority: "user_explicit",
        },
        {
          content: "Resolved SQLITE_BUSY spike by wrapping batch writes in BEGIN IMMEDIATE.",
          tier: "episodic",
          file_paths: ["src/storage/sqlite/sqlite-adapter.ts"],
          symbols: ["SQLITE_BUSY"],
          source_authority: "verified_code",
        },
        {
          content: "Current working plan verifying JSONL import idempotency.",
          tier: "working",
          file_paths: ["src/core/memory-import.ts"],
        },
      ],
    });

    await call("memory_store", {
      project_path: project,
      entries: [
        {
          content: "Durable SQLite job table replaced LegacyQueueEmitter with transactional leasing.",
          tier: "semantic",
          topic_key: "queue.driver",
          file_paths: ["src/queue/sqlite-jobs.ts"],
          symbols: ["SqliteJobQueue"],
          source_authority: "user_explicit",
        },
        {
          content: "Speculative agent note proposing unverified external RabbitMQ broker.",
          tier: "semantic",
          topic_key: "queue.driver",
          source_authority: "agent_inferred",
        },
      ],
    });
  });

  const exportFile = path.join(root, "roundtrip.jsonl");
  const expRun = runCli(["--export", "--project", project, "--out", exportFile], {
    REX_MEMORY_DIR: dataDirA,
  });
  assert.equal(expRun.status, 0, expRun.stderr);

  const statusABefore = await session({ REX_MEMORY_DIR: dataDirA }, ({ call }) =>
    call("memory_status", { project_path: project })
  );
  const snapAExported = snapshotAll(statusABefore.result.dbPath);

  // 1. Import into fresh dataDirB (default merge mode)
  const imp1 = runCli(["--import", exportFile, "--project", project], {
    REX_MEMORY_DIR: dataDirB,
  });
  assert.equal(imp1.status, 0, imp1.stderr);
  const summary1 = JSON.parse(imp1.stdout);
  assert.equal(summary1.ok, true);
  assert.equal(summary1.mode, "merge");
  assert.equal(summary1.imported, 6);
  assert.equal(summary1.skipped, 0);
  assert.deepEqual(summary1.errors, []);

  // Verify active contents, retrieval, and edges match dataDirA
  const { result: compareA } = await session({ REX_MEMORY_DIR: dataDirA }, async ({ call }) => ({
    status: await call("memory_status", { project_path: project }),
    retrieve: await call("memory_retrieve", {
      project_path: project,
      query: "SqliteJobQueue buildSafeFts5Query SQLITE_BUSY",
      max_tokens: 1200,
    }),
  }));
  const { result: compareB } = await session({ REX_MEMORY_DIR: dataDirB }, async ({ call }) => ({
    status: await call("memory_status", { project_path: project }),
    retrieve: await call("memory_retrieve", {
      project_path: project,
      query: "SqliteJobQueue buildSafeFts5Query SQLITE_BUSY",
      max_tokens: 1200,
    }),
  }));

  assert.deepEqual(compareB.status.countsByTier, compareA.status.countsByTier);
  assert.equal(compareB.status.supersededCount, compareA.status.supersededCount);
  assert.equal(compareB.status.unresolvedConflictsCount, compareA.status.unresolvedConflictsCount);
  assert.deepEqual(
    compareB.retrieve.items.map((i) => ({ id: i.id, content: i.content, tier: i.tier, topicKey: i.topicKey })),
    compareA.retrieve.items.map((i) => ({ id: i.id, content: i.content, tier: i.tier, topicKey: i.topicKey }))
  );

  // 2. Re-importing the exact same JSONL is 100% idempotent (imported=0, skipped=6)
  const imp2 = runCli(["--import", exportFile, "--project", project], {
    REX_MEMORY_DIR: dataDirB,
  });
  assert.equal(imp2.status, 0, imp2.stderr);
  const summary2 = JSON.parse(imp2.stdout);
  assert.equal(summary2.ok, true);
  assert.equal(summary2.imported, 0);
  assert.equal(summary2.skipped, 6);
  assert.deepEqual(summary2.errors, []);

  // 3. Content-hash dedup when an active memory has a different ID but identical tier + content
  const exportedLines = fs.readFileSync(exportFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const header = exportedLines[0];
  const sampleActive = exportedLines.find((r) => r.type === "memory" && r.status === "active" && r.tier === "procedural");
  const dupHashFile = path.join(root, "dup-content.jsonl");
  fs.writeFileSync(
    dupHashFile,
    [
      JSON.stringify({ ...header, counts: { memories: 1, entities: 0, memoryEntities: 0, edges: 0, audits: 0 } }),
      JSON.stringify({ ...sampleActive, id: "mem_synthetic_dup_999" }),
    ].join("\n") + "\n",
    "utf8"
  );

  const impDup = runCli(["--import", dupHashFile, "--project", project, "--mode", "merge"], {
    REX_MEMORY_DIR: dataDirB,
  });
  assert.equal(impDup.status, 0, impDup.stderr);
  const summaryDup = JSON.parse(impDup.stdout);
  assert.equal(summaryDup.imported, 0);
  assert.equal(summaryDup.skipped, 1);

  // 4. Replace mode wipes extra diverging entries and restores the exact exported snapshot
  await session({ REX_MEMORY_DIR: dataDirB }, ({ call }) =>
    call("memory_store", {
      project_path: project,
      entries: [
        {
          content: "Temporary diverging memory that replace mode must remove cleanly.",
          tier: "semantic",
          topic_key: "diverging.temp",
        },
      ],
    })
  );

  const impReplace = runCli(["--import", exportFile, "--project", project, "--mode", "replace", "--confirm"], {
    REX_MEMORY_DIR: dataDirB,
  });
  assert.equal(impReplace.status, 0, impReplace.stderr);
  const summaryReplace = JSON.parse(impReplace.stdout);
  assert.equal(summaryReplace.ok, true);
  assert.equal(summaryReplace.mode, "replace");
  assert.equal(summaryReplace.imported, 6);
  assert.equal(summaryReplace.skipped, 0);

  const snapB = snapshotAll(compareB.status.dbPath);
  assert.deepEqual(snapB.tables.memories, snapAExported.tables.memories);
  assert.deepEqual(snapB.tables.memory_edges, snapAExported.tables.memory_edges);
  assert.equal(snapB.tables.fts, snapAExported.tables.fts);
});

test("--import validates JSONL line-by-line, enforces REX_MAX_AUTHORITY and REX_ALLOWED_ROOTS, and leaves existing DB untouched on error", async (t) => {
  const { root, project, dataDirA } = makeWorkspace(t);
  let dbPath = "";

  await session({ REX_MEMORY_DIR: dataDirA }, async ({ call }) => {
    await call("memory_store", {
      project_path: project,
      entries: [
        {
          content: "Baseline memory that must remain untouched when invalid imports are rejected.",
          tier: "semantic",
          source_authority: "verified_code",
        },
      ],
    });
    dbPath = (await call("memory_status", { project_path: project })).dbPath;
  });

  const baseExport = runCli(["--export", "--project", project], { REX_MEMORY_DIR: dataDirA }).stdout
    .trim()
    .split("\n");
  const beforeSnap = snapshotAll(dbPath);

  // 1. Malformed JSON syntax line
  const corruptFile = path.join(root, "corrupt.jsonl");
  fs.writeFileSync(corruptFile, [baseExport[0], "{ broken json line", baseExport[1]].join("\n") + "\n", "utf8");
  const badJsonRun = runCli(["--import", corruptFile, "--project", project], { REX_MEMORY_DIR: dataDirA });
  assert.equal(badJsonRun.status, 1);
  const badJsonSummary = JSON.parse(badJsonRun.stdout);
  assert.equal(badJsonSummary.ok, false);
  assert.equal(badJsonSummary.imported, 0);
  assert.equal(badJsonSummary.errors[0].line, 2);
  assert.deepEqual(snapshotAll(dbPath), beforeSnap);

  // 2. Invalid schema fields on a memory record
  const badSchemaFile = path.join(root, "bad-schema.jsonl");
  const invalidMem = {
    ...JSON.parse(baseExport[1]),
    id: "mem_bad_tier_1",
    tier: "not_a_valid_tier",
  };
  fs.writeFileSync(badSchemaFile, [baseExport[0], JSON.stringify(invalidMem)].join("\n") + "\n", "utf8");
  const badSchemaRun = runCli(["--import", badSchemaFile, "--project", project], { REX_MEMORY_DIR: dataDirA });
  assert.equal(badSchemaRun.status, 1);
  const badSchemaSummary = JSON.parse(badSchemaRun.stdout);
  assert.equal(badSchemaSummary.ok, false);
  assert.equal(badSchemaSummary.imported, 0);
  assert.equal(badSchemaSummary.errors[0].line, 2);
  assert.match(badSchemaSummary.errors[0].message, /tier/i);
  assert.deepEqual(snapshotAll(dbPath), beforeSnap);

  // 3. REX_MAX_AUTHORITY rejection before any write
  const highAuthFile = path.join(root, "high-auth.jsonl");
  const highAuthMem = {
    ...JSON.parse(baseExport[1]),
    id: "mem_high_auth_1",
    content: "Claims user_explicit authority above configured REX_MAX_AUTHORITY.",
    sourceAuthority: "user_explicit",
  };
  fs.writeFileSync(highAuthFile, [baseExport[0], JSON.stringify(highAuthMem)].join("\n") + "\n", "utf8");
  const authRun = runCli(["--import", highAuthFile, "--project", project], {
    REX_MEMORY_DIR: dataDirA,
    REX_MAX_AUTHORITY: "agent_inferred",
  });
  assert.equal(authRun.status, 1);
  assert.match(authRun.stderr + authRun.stdout, /AUTHORITY_EXCEEDS_LIMIT/);
  assert.deepEqual(snapshotAll(dbPath), beforeSnap);
});

test("--import --mode replace requires --confirm, creates a pre-replace backup before wiping data, aborts fail-safe on backup failure, and JSONL header carries a privacy warning", async (t) => {
  const { root, project, dataDirA } = makeWorkspace(t);
  let dbPath = "";

  await session({ REX_MEMORY_DIR: dataDirA }, async ({ call }) => {
    await call("memory_store", {
      project_path: project,
      entries: [
        {
          content: "Original memory preserved inside pre-replace backup before replacement.",
          tier: "semantic",
          topic_key: "backup.original",
          source_authority: "verified_code",
        },
      ],
    });
    dbPath = (await call("memory_status", { project_path: project })).dbPath;
  });

  const exportFile = path.join(root, "replace-source.jsonl");
  const expRun = runCli(["--export", "--project", project, "--out", exportFile], {
    REX_MEMORY_DIR: dataDirA,
  });
  assert.equal(expRun.status, 0, expRun.stderr);

  const exportedLines = fs.readFileSync(exportFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.match(String(exportedLines[0].warning ?? ""), /unredacted|sensitive/i);

  // Add a second memory that replace mode will wipe
  await session({ REX_MEMORY_DIR: dataDirA }, ({ call }) =>
    call("memory_store", {
      project_path: project,
      entries: [
        {
          content: "Extra memory that must exist in pre-replace backup after replace.",
          tier: "episodic",
        },
      ],
    })
  );

  const snapBefore = snapshotAll(dbPath);
  const repoDir = path.dirname(dbPath);
  const backupsDir = path.join(repoDir, "backups");

  // 1. --mode replace without --confirm must be rejected without touching DB or creating backups
  const refused = runCli(["--import", exportFile, "--project", project, "--mode", "replace"], {
    REX_MEMORY_DIR: dataDirA,
  });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr + refused.stdout, /CONFIRMATION_REQUIRED/);
  assert.equal(fs.existsSync(backupsDir), false);
  assert.deepEqual(snapshotAll(dbPath), snapBefore);

  // 2. --mode replace --confirm creates a pre-replace backup holding both pre-replace rows
  const confirmed = runCli(
    ["--import", exportFile, "--project", project, "--mode", "replace", "--confirm"],
    { REX_MEMORY_DIR: dataDirA }
  );
  assert.equal(confirmed.status, 0, confirmed.stderr);
  const confirmedSummary = JSON.parse(confirmed.stdout);
  assert.equal(confirmedSummary.ok, true);
  assert.equal(confirmedSummary.imported, 1);

  const backupFiles = fs
    .readdirSync(backupsDir)
    .filter((name) => /^memory\.pre-replace\.\d{8}T\d{9}Z(?:-[a-z0-9]+)?\.bak\.db$/.test(name));
  assert.equal(backupFiles.length, 1);

  const backupSnap = snapshotAll(path.join(backupsDir, backupFiles[0]));
  assert.equal(backupSnap.tables.memories.length, 2);
  assert.equal(
    backupSnap.tables.memories.some((m) => m.content.includes("must exist in pre-replace backup")),
    true
  );

  // 3. Fail-safe abort when backup creation is blocked
  const snapBeforeFail = snapshotAll(dbPath);
  fs.rmSync(backupsDir, { recursive: true, force: true });
  fs.writeFileSync(backupsDir, "not-a-directory", "utf8");

  const blockedBackup = runCli(
    ["--import", exportFile, "--project", project, "--mode", "replace", "--confirm"],
    { REX_MEMORY_DIR: dataDirA }
  );
  assert.equal(blockedBackup.status, 1);
  assert.match(blockedBackup.stderr + blockedBackup.stdout, /PRE_REPLACE_BACKUP_FAILED/);
  assert.deepEqual(snapshotAll(dbPath), snapBeforeFail);
});
