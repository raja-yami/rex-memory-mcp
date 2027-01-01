import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  legacyProject, metaRows, openDatabase, readOnly, registerSourceModules, session, snapshotAll, tempRoot, vecDimensions,
} from "./helpers.mjs";

registerSourceModules();

const DEFAULT_MODEL = "Xenova/all-MiniLM-L6-v2";

test("A new database records model, dimensions and schema version in rex_meta", async (t) => {
  const root = tempRoot(t);
  const project = path.join(root, "proj");
  fs.mkdirSync(project);
  const env = { REX_MEMORY_DIR: path.join(root, "data"), REX_EMBEDDING_DIMS: "512", REX_EMBEDDING_MODEL: "example/model-512" };
  const { result: status } = await session(env, async ({ call }) => {
    await openDatabase(call, project);
    return call("memory_status", { project_path: project });
  });

  assert.deepEqual(metaRows(status.dbPath), {
    embedding_dims: "512",
    embedding_model_id: "example/model-512",
    embedding_schema_version: "1",
  });
  assert.equal(vecDimensions(status.dbPath), 512);
  const db = readOnly(status.dbPath);
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 4);
  db.close();
});

test("Migration from a v0.1.1 database (384) adds metadata, keeps every existing object and row, and is repeatable", async (t) => {
  const { dataDir, project, dbPath } = await legacyProject(t, "v0.1.1-memory-384.sql");
  const before = snapshotAll(dbPath);
  assert.equal(before.userVersion, 2);
  assert.ok(before.tables.memories.length >= 4);
  assert.equal(before.tables.vec, 2);
  const env = { REX_MEMORY_DIR: dataDir };

  const first = await session(env, ({ call }) =>
    call("memory_retrieve", { project_path: project, query: "node:sqlite local storage" }));
  assert.ok(first.result.items.some((item) => item.content.includes("node:sqlite")), "existing memories stay searchable");

  const afterFirst = snapshotAll(dbPath);
  assert.equal(afterFirst.userVersion, 4);
  assert.deepEqual(metaRows(dbPath), {
    embedding_dims: "384", embedding_model_id: DEFAULT_MODEL, embedding_schema_version: "1",
  });
  const oldNames = new Set(before.objects.map((o) => o.name));
  for (const object of before.objects) {
    if (object.name === "memory_entities") {
      assert.match(
        String(afterFirst.objects.find((o) => o.name === "memory_entities")?.sql ?? ""),
        /provenance/i,
        "memory_entities adds provenance column"
      );
      continue;
    }
    assert.deepEqual(afterFirst.objects.find((o) => o.name === object.name), object, `object ${object.name} is unchanged`);
  }
  const added = afterFirst.objects.filter((o) => !oldNames.has(o.name)).map((o) => o.name)
    .filter((name) => !name.startsWith("sqlite_autoindex"));
  assert.deepEqual(added, ["rex_meta"], "migration only adds rex_meta");
  const stripCounters = (rows) => rows.map(({ access_count, ...rest }) => rest);
  assert.deepEqual(stripCounters(afterFirst.tables.memories), stripCounters(before.tables.memories),
    "memory rows are unchanged apart from access counters");
  for (const name of ["memory_edges", "memory_audit_log", "entities", "fts", "vec"]) {
    assert.deepEqual(afterFirst.tables[name], before.tables[name], `${name} is unchanged`);
  }
  assert.deepEqual(
    afterFirst.tables.memory_entities,
    before.tables.memory_entities.map((r) => ({ ...r, provenance: "unknown" })),
    "existing memory_entities rows default provenance to unknown"
  );

  // A second open must not change anything.
  await session(env, ({ call }) => call("memory_status", { project_path: project }));
  assert.deepEqual(snapshotAll(dbPath), afterFirst);
});

test("Migration of a v0.1.1 database built with 768 dimensions records the real index dimension", async (t) => {
  const { dataDir, project, dbPath } = await legacyProject(t, "v0.1.1-memory-768.sql");
  await session({ REX_MEMORY_DIR: dataDir }, ({ call }) => openDatabase(call, project));
  assert.deepEqual(metaRows(dbPath), {
    embedding_dims: "768", embedding_model_id: DEFAULT_MODEL, embedding_schema_version: "1",
  });
  assert.equal(vecDimensions(dbPath), 768, "the vector table is not rebuilt by the migration");
});

test("A failing migration rolls back completely and leaves the v0.1.1 database at user_version 2", async (t) => {
  const { dataDir, project, dbPath } = await legacyProject(t, "v0.1.1-memory-384.sql");
  // A table with the same name but another shape makes the metadata write fail mid-migration.
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE rex_meta (unrelated TEXT)");
  db.close();
  const before = snapshotAll(dbPath);

  // memory_prune opens the database for writing, which attempts the migration.
  const failed = await session({ REX_MEMORY_DIR: dataDir }, ({ client }) =>
    client.callTool({ name: "memory_prune", arguments: { project_path: project } }));
  assert.equal(failed.result.isError, true);

  const after = snapshotAll(dbPath);
  assert.equal(after.userVersion, 2, "user_version is not advanced");
  assert.deepEqual(after, before, "no partial migration state remains");
});

test("Reopening a migrated database does not rewrite its metadata", async (t) => {
  const root = tempRoot(t);
  const project = path.join(root, "proj");
  fs.mkdirSync(project);
  const env = { REX_MEMORY_DIR: path.join(root, "data") };
  const { result: first } = await session(env, async ({ call }) => {
    await openDatabase(call, project);
    return call("memory_status", { project_path: project });
  });
  const db = new DatabaseSync(first.dbPath);
  db.prepare("UPDATE rex_meta SET value = 'marker' WHERE key = 'embedding_schema_version'").run();
  db.close();
  await session(env, ({ call }) => openDatabase(call, project));
  assert.equal(metaRows(first.dbPath).embedding_schema_version, "marker");
});
