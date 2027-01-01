import assert from "node:assert/strict";
import test from "node:test";
import { registerSourceModules, tempRoot } from "./helpers.mjs";
registerSourceModules();
const { loadConfig } = await import("../src/config/env.ts");
const { OnnxLocalEmbeddingProvider } = await import("../src/embeddings/onnx-provider.ts");

function config(t, env = {}) {
  const before = process.env;
  process.env = { ...before, REX_MEMORY_DIR: tempRoot(t), REX_EMBEDDING_PROFILE: "",
    REX_EMBEDDING_MODEL: "", REX_EMBEDDING_DIMS: "", REX_OFFLINE_ONLY: "", ...env };
  try { return loadConfig(); } finally { process.env = before; }
}

test("legacy defaults and invalid profile or dimensions", t => {
  const c = config(t);
  assert.equal(c.embeddingModel, "Xenova/all-MiniLM-L6-v2");
  assert.equal(c.embeddingProfile.id, "default");
  assert.equal(c.offlineOnly, false);
  assert.throws(() => config(t, { REX_EMBEDDING_PROFILE: "unknown" }), /REX_EMBEDDING_PROFILE.*default/);
  for (const value of ["15", "384oops", "-1", "1.5"])
    assert.throws(() => config(t, { REX_EMBEDDING_DIMS: value }), /REX_EMBEDDING_DIMS/);
});

test("provider applies asymmetric prefixes before inference", async t => {
  const seen = [];
  const provider = new OnnxLocalEmbeddingProvider({
    modelId: "fixture", dimensions: 16, modelsDir: tempRoot(t), idleTimeoutMs: 10000,
    queryPrefix: "q: ", documentPrefix: "d: ",
    loadRuntime: async () => ({ env: {}, pipeline: async () => async text => {
      seen.push(text);
      return { data: new Float32Array(16) };
    } })
  });
  t.after(() => provider.dispose());
  await provider.warmupBlocking();
  await provider.tryEmbedNonBlocking("  simpan  ");
  await provider.tryEmbedNonBlocking("cari", "query");
  assert.deepEqual(seen.slice(1), ["d: simpan", "q: cari"]);
});

test("offline cache miss forbids remote loading and returns lexical fallback", async t => {
  const c = config(t, { REX_OFFLINE_ONLY: "1" });
  const env = {};
  let remote = 0;
  const provider = new OnnxLocalEmbeddingProvider({
    modelId: "fixture", dimensions: 16, modelsDir: c.modelsDir, idleTimeoutMs: 10000,
    offlineOnly: c.offlineOnly,
    loadRuntime: async () => ({ env, pipeline: async (_, __, options) => {
      if (env.allowRemoteModels || !options.local_files_only) remote++;
      throw Error("empty cache");
    } })
  });
  t.after(() => provider.dispose());
  await assert.rejects(provider.warmupBlocking(), /empty cache/);
  assert.equal(remote, 0);
  assert.equal(env.allowRemoteModels, false);
  assert.equal(await provider.tryEmbedNonBlocking("test"), null);
});

test("E5 profile, explicit overrides and same-model reindex", async t => {
  const { MemoryPipelineOrchestrator } = await import("../src/pipeline/orchestrator.ts");
  const env = { REX_EMBEDDING_PROFILE: "multilingual-e5-small", REX_OFFLINE_ONLY: "true" };
  const c = config(t, env);
  assert.equal(c.embeddingModel, "Xenova/multilingual-e5-small");
  assert.equal(c.embeddingDims, 384);
  assert.equal(c.offlineOnly, true);
  assert.equal(c.embeddingProfile.queryPrefix, "query: ");
  assert.equal(c.embeddingProfile.documentPrefix, "passage: ");
  const custom = config(t, { ...env, REX_EMBEDDING_MODEL: "custom/model", REX_EMBEDDING_DIMS: "512" });
  assert.equal(custom.embeddingDims, 512);
  assert.equal(custom.embeddingModel, "custom/model");
  assert.equal(custom.embeddingProfile.queryPrefix, "query: ");
  const projectPath = tempRoot(t);
  const open = profile => new MemoryPipelineOrchestrator({ ...c, embeddingMode: "onnx", ...profile }, {
    embeddingProvider: { modelId: profile.embeddingModel, dimensions: 384, configuredMode: "onnx",
      isReady: () => true, getState: () => "ready", dispose: async () => {},
      warmupBlocking: async () => new Float32Array(384),
      tryEmbedNonBlocking: async () => new Float32Array(384).fill(0.05) }
  });
  const legacy = config(t);
  const first = open({ embeddingModel: legacy.embeddingModel, embeddingProfile: legacy.embeddingProfile });
  await first.storeBatch({ projectPath, entries: [{ content: "Simpan konfigurasi lokal", tier: "semantic" }] });
  await first.shutdown();
  const next = open(c);
  t.after(() => next.shutdown());
  assert.equal((await next.getStatus(projectPath)).embeddingEngine.indexStatus, "mismatch_model");
  assert.equal((await next.reindexEmbeddings(projectPath)).reindexed, 1);
  const status = await next.getStatus(projectPath);
  assert.equal(status.embeddingEngine.indexStatus, "ok");
  assert.equal(status.embeddingEngine.indexModel, c.embeddingModel + "#profile=" + env.REX_EMBEDDING_PROFILE);
  await next.shutdown();
  const unprefixed = open({ embeddingModel: c.embeddingModel, embeddingProfile: legacy.embeddingProfile });
  t.after(() => unprefixed.shutdown());
  assert.equal((await unprefixed.getStatus(projectPath)).embeddingEngine.indexStatus, "mismatch_model");
});

test("actual Transformers runtime makes zero fetch attempts on offline cache miss", async t => {
  const original = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = async () => { attempts++; throw Error("unexpected network"); };
  t.after(() => { globalThis.fetch = original; });
  const provider = new OnnxLocalEmbeddingProvider({
    modelId: "fixture/missing-offline-model", dimensions: 384, modelsDir: tempRoot(t),
    idleTimeoutMs: 10000, offlineOnly: true,
  });
  t.after(() => provider.dispose());
  await assert.rejects(provider.warmupBlocking(), /local_files_only|allowRemoteModels|not found locally/);
  assert.equal(attempts, 0);
  assert.equal(provider.getState(), "error");
});
