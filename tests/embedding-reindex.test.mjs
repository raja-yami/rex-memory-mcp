import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { metaRows, readOnly, registerSourceModules, tempRoot, vecDimensions } from "./helpers.mjs";

registerSourceModules();
// A deterministic provider that never loads a model.
function fakeProvider({ modelId, dimensions, failAfter = Infinity }) {
  let calls = 0;
  const embed = (text) => {
    if (++calls > failAfter) throw new Error("simulated embedding failure");
    const vec = new Float32Array(dimensions);
    for (let i = 0; i < text.length; i++) vec[(text.charCodeAt(i) * 31 + i) % dimensions] += 1;
    let norm = 0;
    for (const v of vec) norm += v * v;
    norm = Math.sqrt(norm) || 1;
    return vec.map((v) => v / norm);
  };
  return {
    modelId, dimensions, configuredMode: "onnx",
    getState: () => "ready", isReady: () => true,
    tryEmbedNonBlocking: async (text) => embed(text),
    warmupBlocking: async () => embed("warmup"),
    dispose: async () => {},
  };
}

test("reindex rebuilds the vector index with the active model and restores status ok", async (t) => {
  const { MemoryPipelineOrchestrator } = await import("../src/pipeline/orchestrator.ts");
  const { loadConfig } = await import("../src/config/env.ts");
  const root = tempRoot(t);
  const project = path.join(root, "proj");
  fs.mkdirSync(project);
  const previous = process.env.REX_MEMORY_DIR;
  process.env.REX_MEMORY_DIR = path.join(root, "data");
  t.after(() => { if (previous === undefined) delete process.env.REX_MEMORY_DIR; else process.env.REX_MEMORY_DIR = previous; });
  const config = (embeddingModel, embeddingDims) => ({ ...loadConfig(), embeddingMode: "onnx", embeddingModel, embeddingDims });
  const make = (model, dims, extra = {}) => new MemoryPipelineOrchestrator(config(model, dims), {
    embeddingProvider: fakeProvider({ modelId: model, dimensions: dims, ...extra }),
  });

  const a = make("fake/model-a", 384);
  const entries = [
    { content: "Use Postgres database driver for persistence", tier: "semantic", topicKey: "db.driver" },
    { content: "Never log to stdout in stdio servers", tier: "procedural" },
    { content: "Debugging notes from the SQLITE_BUSY incident", tier: "episodic" },
  ];
  await a.storeBatch({ projectPath: project, entries });
  await a.storeBatch({ projectPath: project, entries: [{ content: "Replaced Postgres with node:sqlite", tier: "semantic", topicKey: "db.driver" }] });
  const before = await a.getStatus(project);
  await a.shutdown();
  assert.equal(before.embeddingEngine.indexStatus, "ok");
  assert.equal(before.embeddingEngine.indexModel, "fake/model-a");
  const dbPath = before.dbPath;

  const snapshot = () => {
    const db = readOnly(dbPath);
    try {
      return {
        memories: db.prepare("SELECT id, content, status, topic_key FROM memories ORDER BY id").all().map((r) => ({ ...r })),
        audit: Number(db.prepare("SELECT COUNT(*) AS n FROM memory_audit_log").get().n),
      };
    } finally {
      db.close();
    }
  };
  const rowsBefore = snapshot();

  // A failing provider must leave the database untouched.
  const failing = make("fake/model-b", 768, { failAfter: 1 });
  assert.equal((await failing.getStatus(project)).embeddingEngine.indexStatus, "mismatch_dims");
  await assert.rejects(() => failing.reindexEmbeddings(project), /simulated embedding failure/);
  await failing.shutdown();
  assert.equal(vecDimensions(dbPath), 384, "failed reindex keeps the old vector table");
  assert.equal(metaRows(dbPath).embedding_model_id, "fake/model-a");
  assert.deepEqual(snapshot(), rowsBefore);

  const b = make("fake/model-b", 768);
  const result = await b.reindexEmbeddings(project);
  assert.equal(result.repoId, before.repoId);
  assert.equal(result.reindexed, 3, "three active memories are embedded");
  const after = await b.getStatus(project);
  assert.equal(after.embeddingEngine.indexStatus, "ok");
  assert.equal(after.embeddingEngine.indexDimensions, 768);
  assert.equal(after.embeddingEngine.indexModel, "fake/model-b");
  assert.equal(after.pendingEmbeddingsCount, 0);
  assert.equal(vecDimensions(dbPath), 768);
  assert.deepEqual(metaRows(dbPath), {
    embedding_dims: "768", embedding_model_id: "fake/model-b", embedding_schema_version: "1",
  });
  const db = readOnly(dbPath);
  try {
    assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM memories WHERE status = 'active' AND embedding_status = 'ready'").get().n), 3);
    assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM memories WHERE status != 'active' AND embedding_blob IS NOT NULL").get().n), 0);
  } finally {
    db.close();
  }
  assert.deepEqual(snapshot(), rowsBefore, "memory content, status and audit log are unchanged");
  const found = await b.retrieve({ query: "Postgres database driver", projectPath: project, maxTokens: 1200 });
  assert.equal(found.retrievalMode, "hybrid-onnx-bm25");
  assert.ok(found.items.length > 0);

  // Running it again on a healthy index is safe.
  const repeat = await b.reindexEmbeddings(project);
  assert.equal(repeat.reindexed, 3);
  assert.equal((await b.getStatus(project)).embeddingEngine.indexStatus, "ok");
  await b.shutdown();
});

test("--reindex refuses to run in bm25-only mode", async (t) => {
  const root = tempRoot(t);
  const result = spawnSync(process.execPath, [path.resolve("dist/index.js"), "--reindex"], {
    cwd: root,
    input: "",
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, REX_MEMORY_DIR: path.join(root, "data"), REX_EMBEDDING_MODE: "bm25-only" },
  });
  assert.notEqual(result.status, 0, `expected a non-zero exit, got ${result.status}`);
  assert.match(result.stderr, /bm25-only/);
  assert.equal(fs.existsSync(path.join(root, "data", "repos")), false, "no database is created");
});
