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
