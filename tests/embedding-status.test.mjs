import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { legacyProject, metaRows, openDatabase, registerSourceModules, session, tempRoot, vecDimensions } from "./helpers.mjs";

registerSourceModules();

const DEFAULT_MODEL = "Xenova/all-MiniLM-L6-v2";

test("memory_status reports an ok index for a new database", async (t) => {
  const root = tempRoot(t);
  const project = path.join(root, "proj");
  fs.mkdirSync(project);
  const { result: status } = await session({ REX_MEMORY_DIR: path.join(root, "data") }, async ({ call }) => {
    await openDatabase(call, project);
    return call("memory_status", { project_path: project });
  });

  assert.equal(status.embeddingEngine.indexStatus, "ok");
  assert.equal(status.embeddingEngine.indexDimensions, 384);
  assert.equal(status.embeddingEngine.indexModel, DEFAULT_MODEL);
});

test("Changing REX_EMBEDDING_DIMS reports mismatch_dims, keeps serving via BM25, and writes no vectors", async (t) => {
  const root = tempRoot(t);
  const project = path.join(root, "proj");
  fs.mkdirSync(project);
  const env = { REX_MEMORY_DIR: path.join(root, "data") };
  const base = { project_path: project };

  await session({ ...env, REX_EMBEDDING_DIMS: "384" }, ({ call }) =>
    call("memory_store", { ...base, entries: [{ content: "Original Postgres driver decision", tier: "semantic" }] }));
  const second = await session({ ...env, REX_EMBEDDING_DIMS: "768" }, async ({ call }) => {
    const status = await call("memory_status", base);
    const stored = await call("memory_store", { ...base, entries: [{ content: "Added after the dimension change", tier: "semantic" }] });
    const found = await call("memory_retrieve", { ...base, query: "Postgres driver decision" });
    await call("memory_status", base);
    return { status, stored, found };
  });
  const { status, stored, found } = second.result;

  assert.equal(status.embeddingEngine.dimensions, 768);
  assert.equal(status.embeddingEngine.indexStatus, "mismatch_dims");
  assert.equal(status.embeddingEngine.indexDimensions, 384);
  assert.equal(status.embeddingEngine.indexModel, DEFAULT_MODEL);
  assert.equal(stored.stored.length, 1);
  assert.ok(found.items.some((item) => item.content.includes("Postgres")), "BM25 still finds the old memory");
  assert.equal(found.retrievalMode, "lexical-bm25-graph");
  assert.equal(vecDimensions(status.dbPath), 384, "vector table is untouched");
  assert.equal(metaRows(status.dbPath).embedding_dims, "384", "meta is untouched");
  const warnings = second.stderr().split(/\r?\n/).filter((line) => /mismatch_dims/.test(line));
  assert.equal(warnings.length, 1, `expected one mismatch warning, got ${warnings.length}: ${second.stderr()}`);
});

test("Changing REX_EMBEDDING_MODEL with the same dimensions reports mismatch_model", async (t) => {
  const root = tempRoot(t);
  const project = path.join(root, "proj");
  fs.mkdirSync(project);
  const env = { REX_MEMORY_DIR: path.join(root, "data") };
  const base = { project_path: project };

  await session(env, ({ call }) => openDatabase(call, project));
  const { result: status } = await session({ ...env, REX_EMBEDDING_MODEL: "example/other-model" }, ({ call }) =>
    call("memory_status", base));

  assert.equal(status.embeddingEngine.dimensions, 384);
  assert.equal(status.embeddingEngine.indexDimensions, 384);
  assert.equal(status.embeddingEngine.indexModel, DEFAULT_MODEL);
  assert.equal(status.embeddingEngine.indexStatus, "mismatch_model");
  assert.equal(metaRows(status.dbPath).embedding_model_id, DEFAULT_MODEL);
});

test("A migrated v0.1.1 database built with 768 dimensions reports its real dimension", async (t) => {
  const { dataDir, project } = await legacyProject(t, "v0.1.1-memory-768.sql");
  const base = { project_path: project };

  const { result: defaults } = await session({ REX_MEMORY_DIR: dataDir }, ({ call }) => call("memory_status", base));
  assert.equal(defaults.embeddingEngine.indexStatus, "mismatch_dims");
  assert.equal(defaults.embeddingEngine.indexDimensions, 768);

  const { result: matching } = await session({ REX_MEMORY_DIR: dataDir, REX_EMBEDDING_DIMS: "768" }, ({ call }) =>
    call("memory_status", base));
  assert.equal(matching.embeddingEngine.indexStatus, "ok");
  assert.equal(matching.embeddingEngine.indexDimensions, 768);
});

test("A migrated v0.1.1 database (384) reports an ok index with the default model", async (t) => {
  const { dataDir, project } = await legacyProject(t, "v0.1.1-memory-384.sql");
  const { result: status } = await session({ REX_MEMORY_DIR: dataDir }, ({ call }) =>
    call("memory_status", { project_path: project }));
  assert.equal(status.embeddingEngine.indexStatus, "ok");
  assert.equal(status.embeddingEngine.indexDimensions, 384);
  assert.equal(status.embeddingEngine.indexModel, DEFAULT_MODEL);
});
