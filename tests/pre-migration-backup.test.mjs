import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { legacyProject, openDatabase, registerSourceModules, session, snapshotAll, tempRoot } from "./helpers.mjs";

registerSourceModules();

const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

function snapshotCopy(t, srcDbPath) {
  const copyDir = tempRoot(t, "rex-bak-snap-");
  const copyPath = path.join(copyDir, "memory.db");
  fs.copyFileSync(srcDbPath, copyPath);
  return snapshotAll(copyPath);
}

test("Pre-migration backup automatically snapshots legacy DB before schema migration, skips already-current and brand-new DBs, and stays silent on read-only status", async (t) => {
  const { project, dataDir, dbPath } = await legacyProject(t, "v0.1.1-memory-384.sql");
  const repoDir = path.dirname(dbPath);
  const backupsDir = path.join(repoDir, "backups");
  const beforeSnap = snapshotCopy(t, dbPath);
  assert.equal(beforeSnap.userVersion, 2);

  // 1. Read-only memory_status must NOT create backups/ or migrate
  await session({ REX_MEMORY_DIR: dataDir }, ({ call }) =>
    call("memory_status", { project_path: project })
  );
  assert.equal(fs.existsSync(backupsDir), false);

  // 2. First write open triggers pre-migration backup BEFORE migrating 2 -> 3
  await session({ REX_MEMORY_DIR: dataDir }, ({ call }) => openDatabase(call, project));
  assert.equal(fs.existsSync(backupsDir), true);

  const backupFiles = fs.readdirSync(backupsDir).sort();
  assert.equal(backupFiles.length, 1);
  assert.match(backupFiles[0], /^memory\.v2-to-v4\.\d{8}T\d{9}Z(?:-[a-z0-9]+)?\.bak\.db$/);

  const backupPath = path.join(backupsDir, backupFiles[0]);
  const backupSnap = snapshotCopy(t, backupPath);
  assert.equal(backupSnap.userVersion, 2, "backup preserves pre-migration user_version 2");
  assert.deepEqual(backupSnap, beforeSnap, "backup contains exact pre-migration rows, FTS, and vectors");

  const migratedSnap = snapshotCopy(t, dbPath);
  assert.equal(migratedSnap.userVersion, 4, "live database migrated to user_version 4");

  // 3. Reopening the migrated v3 DB creates NO duplicate backup
  await session({ REX_MEMORY_DIR: dataDir }, ({ call }) => openDatabase(call, project));
  assert.deepEqual(fs.readdirSync(backupsDir).sort(), backupFiles);

  // 4. Brand-new database creates NO pre-migration backup
  const freshRoot = tempRoot(t, "rex-fresh-nobak-");
  const freshProj = path.join(freshRoot, "fresh-app");
  const freshData = path.join(freshRoot, "data");
  fs.mkdirSync(freshProj, { recursive: true });
  const { result: freshStatus } = await session({ REX_MEMORY_DIR: freshData }, async ({ call }) => {
    await call("memory_store", {
      project_path: freshProj,
      entries: [{ content: "Fresh v3 database requires no pre-migration backup.", tier: "semantic" }],
    });
    return call("memory_status", { project_path: freshProj });
  });
  assert.equal(fs.existsSync(path.join(path.dirname(freshStatus.dbPath), "backups")), false);
});

test("Pre-migration backup enforces REX_MAX_BACKUPS retention while leaving unrelated files untouched", async (t) => {
  const { project, dataDir, dbPath } = await legacyProject(t, "v0.1.1-memory-384.sql");
  const backupsDir = path.join(path.dirname(dbPath), "backups");
  fs.mkdirSync(backupsDir, { recursive: true });

  const oldBackups = [
    "memory.v1-to-v2.20260101T000000001Z.bak.db",
    "memory.v1-to-v2.20260101T000000002Z.bak.db",
    "memory.v1-to-v2.20260101T000000003Z.bak.db",
    "memory.v1-to-v2.20260101T000000004Z.bak.db",
  ];
  for (const name of oldBackups) {
    fs.writeFileSync(path.join(backupsDir, name), "legacy-backup-placeholder", "utf8");
  }
  fs.writeFileSync(path.join(backupsDir, "README.keep.txt"), "keep me", "utf8");

  await session({ REX_MEMORY_DIR: dataDir, REX_MAX_BACKUPS: "3" }, ({ call }) =>
    openDatabase(call, project)
  );

  const remaining = fs.readdirSync(backupsDir).sort();
  const bakOnly = remaining.filter((f) => f.endsWith(".bak.db"));
  assert.equal(bakOnly.length, 3, "retains only newest REX_MAX_BACKUPS backup files");
  assert.equal(bakOnly.includes("memory.v1-to-v2.20260101T000000001Z.bak.db"), false);
  assert.equal(bakOnly.includes("memory.v1-to-v2.20260101T000000002Z.bak.db"), false);
  assert.equal(bakOnly.includes("memory.v1-to-v2.20260101T000000003Z.bak.db"), true);
  assert.equal(bakOnly.includes("memory.v1-to-v2.20260101T000000004Z.bak.db"), true);
  assert.equal(bakOnly.some((f) => f.startsWith("memory.v2-to-v4.")), true);
  assert.equal(remaining.includes("README.keep.txt"), true);
});

test("Pre-migration backup failure aborts schema migration fail-safe before any write or DDL modifies memory.db", async (t) => {
  const { project, dataDir, dbPath } = await legacyProject(t, "v0.1.1-memory-384.sql");
  const hashBefore = sha256(dbPath);
  const snapBefore = snapshotCopy(t, dbPath);

  // Block backups directory creation deterministically across Windows/Linux/macOS using a regular file
  const blockerPath = path.join(path.dirname(dbPath), "backups");
  fs.writeFileSync(blockerPath, "not-a-directory", "utf8");

  const { result: failedCall } = await session({ REX_MEMORY_DIR: dataDir }, ({ client }) =>
    client.callTool({ name: "memory_prune", arguments: { project_path: project } })
  );

  assert.equal(failedCall.isError, true);
  assert.match(failedCall.content[0].text, /PRE_MIGRATION_BACKUP_FAILED/);

  // memory.db must remain byte-for-byte identical at user_version 2!
  assert.equal(sha256(dbPath), hashBefore);
  assert.deepEqual(snapshotCopy(t, dbPath), snapBefore);
});
