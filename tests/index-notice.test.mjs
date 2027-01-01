import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { registerSourceModules, session, tempRoot } from "./helpers.mjs";

registerSourceModules();

const ENVELOPE_KEYS = ["repoId", "maxTokens", "retrievalMode", "tokensUsed", "omittedCount", "cacheHit", "items"];

// Estimates the whole JSON payload the way the server does, using the production estimator.
async function estimator() {
  const { estimateTokens } = await import("../src/core/token-budget.ts");
  return (value) => estimateTokens(JSON.stringify(value));
}

function setup(t) {
  const root = tempRoot(t);
  const project = path.join(root, "proj");
  fs.mkdirSync(project);
  return { env: { REX_MEMORY_DIR: path.join(root, "data") }, base: { project_path: project } };
}

async function seed(env, base) {
  await session({ ...env, REX_EMBEDDING_DIMS: "384" }, ({ call }) =>
    call("memory_store", { ...base, entries: [{ content: "Original Postgres driver decision", tier: "semantic" }] }));
}

test("memory_retrieve and memory_status carry a notice on mismatch_dims", async (t) => {
  const { env, base } = setup(t);
  await seed(env, base);
  const { result } = await session({ ...env, REX_EMBEDDING_DIMS: "768" }, async ({ call }) => ({
    found: await call("memory_retrieve", { ...base, query: "Postgres driver decision" }),
    status: await call("memory_status", base),
  }));

  for (const [name, payload] of Object.entries(result)) {
    assert.equal(typeof payload.notice, "string", `${name} has a notice`);
    assert.match(payload.notice, /rex-memory-mcp --reindex --project/);
    assert.match(payload.notice, /REX_EMBEDDING_MODEL/);
    assert.match(payload.notice, /REX_EMBEDDING_DIMS/);
    assert.match(payload.notice, /dimensions/i);
  }
  assert.equal(result.status.embeddingEngine.indexStatus, "mismatch_dims");
  assert.ok(result.found.items.length > 0, "BM25 results are still returned");
});

test("memory_retrieve and memory_status carry a notice on mismatch_model", async (t) => {
  const { env, base } = setup(t);
  await seed(env, base);
  const { result } = await session({ ...env, REX_EMBEDDING_MODEL: "example/other-model" }, async ({ call }) => ({
    found: await call("memory_retrieve", { ...base, query: "Postgres driver decision" }),
    status: await call("memory_status", base),
  }));

  for (const [name, payload] of Object.entries(result)) {
    assert.equal(typeof payload.notice, "string", `${name} has a notice`);
    assert.match(payload.notice, /rex-memory-mcp --reindex --project/);
    assert.match(payload.notice, /model/i);
  }
  assert.equal(result.status.embeddingEngine.indexStatus, "mismatch_model");
});

test("An ok index adds no notice key and leaves the retrieve envelope unchanged", async (t) => {
  const { env, base } = setup(t);
  await seed(env, base);
  const { result } = await session(env, async ({ call }) => ({
    found: await call("memory_retrieve", { ...base, query: "Postgres driver decision" }),
    status: await call("memory_status", base),
  }));

  assert.equal(result.status.embeddingEngine.indexStatus, "ok");
  assert.ok(!("notice" in result.found));
  assert.ok(!("notice" in result.status));
  assert.deepEqual(Object.keys(result.found), ENVELOPE_KEYS);
});

test("The retrieve response stays within max_tokens with the notice, including the smallest budget", async (t) => {
  const { env, base } = setup(t);
  await seed(env, base);
  const cost = await estimator();
  const { result } = await session({ ...env, REX_EMBEDDING_DIMS: "768" }, async ({ call }) => {
    const out = {};
    for (const max_tokens of [100, 130, 200, 400, 1200]) {
      out[max_tokens] = await call("memory_retrieve", { ...base, query: `Postgres driver decision ${max_tokens}`, max_tokens });
    }
    return out;
  });

  for (const [limit, payload] of Object.entries(result)) {
    assert.ok(cost(payload) <= Number(limit), `limit ${limit}: ${cost(payload)} tokens`);
  }
  assert.equal(typeof result[1200].notice, "string", "the default budget keeps the notice");
  assert.equal(typeof result[400].notice, "string");
});

test("strict offline cache miss becomes visible even for a previously cached query", async t => {
  const { env, base } = setup(t);
  await seed(env, base);
  const cost = await estimator();
  await session({ ...env, REX_EMBEDDING_MODE: "onnx", REX_OFFLINE_ONLY: "1" }, async ({ call }) => {
    const request = { ...base, query: "Postgres driver decision", max_tokens: 100 };
    const before = await call("memory_status", base);
    assert.equal(before.notice, undefined);
    await call("memory_retrieve", request);
    let status;
    for (let i = 0; i < 100; i++) {
      status = await call("memory_status", base);
      if (status.embeddingEngine.runtimeState === "error") break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(status.embeddingEngine.runtimeState, "error");
    assert.match(status.notice, /REX_OFFLINE_ONLY.*BM25.*--warmup.*online.*cache/i);
    const found = await call("memory_retrieve", request);
    assert.equal(found.retrievalMode, "lexical-bm25-graph");
    assert.match(found.notice, /BM25.*--warmup.*online.*cache/i);
    assert.ok(cost(found) <= request.max_tokens);
    const full = await call("memory_retrieve", { ...request, max_tokens: 1200 });
    assert.ok(full.items.some(item => item.content === "Original Postgres driver decision"));
  });
});
