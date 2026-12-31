import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fact, fixture, parseToolJson, registerSourceModules, session, tempRoot } from "./helpers.mjs";

registerSourceModules();

const BASE_ENVELOPE_KEYS = ["repoId", "maxTokens", "retrievalMode", "tokensUsed", "omittedCount", "cacheHit", "items"];

async function estimator() {
  const { estimateTokens } = await import("../src/core/token-budget.ts");
  return (value) => estimateTokens(JSON.stringify(value));
}

test("tokensIfAll is absent when omittedCount is 0 and envelope stays byte-for-byte unchanged", async (t) => {
  const { store, run } = await fixture(t);
  await store(
    fact("Single memory fact about SQLite WAL durability.", {
      topic_key: "storage.wal",
      file_paths: ["src/storage/sqlite/sqlite-adapter.ts"],
      source_authority: "verified_code",
    })
  );

  const res = await run("memory_retrieve", {
    query: "SQLite WAL durability",
    max_tokens: 1200,
  });

  assert.equal(res.omittedCount, 0);
  assert.equal("tokensIfAll" in res, false);
  assert.deepEqual(Object.keys(res), BASE_ENVELOPE_KEYS);
});

test("tokensIfAll is present when omittedCount > 0 and re-querying with it fits all items", async (t) => {
  const { store, run } = await fixture(t);
  const entries = Array.from({ length: 6 }, (_, i) =>
    fact(
      `Architecture note ${i + 1} for token budget truncation covering SQLite adapter pool caching, retrieval ranking, and WAL safety invariants.`,
      {
        topic_key: `arch.note_${i + 1}`,
        file_paths: [`src/module_${i + 1}.ts`],
        symbols: [`ModuleHandler${i + 1}`],
        source_authority: "verified_code",
      }
    )
  );
  await store(...entries);

  const truncated = await run("memory_retrieve", {
    query: "SQLite adapter pool caching retrieval ranking WAL safety",
    max_tokens: 300,
  });

  assert.ok(truncated.omittedCount > 0, `Expected omittedCount > 0, got ${truncated.omittedCount}`);
  assert.equal(Number.isInteger(truncated.tokensIfAll), true, "tokensIfAll must be an integer when truncated");
  assert.ok(
    truncated.tokensIfAll > truncated.maxTokens,
    `Expected tokensIfAll (${truncated.tokensIfAll}) > maxTokens (${truncated.maxTokens})`
  );
  assert.ok(truncated.tokensUsed <= truncated.maxTokens);

  const full = await run("memory_retrieve", {
    query: "SQLite adapter pool caching retrieval ranking WAL safety",
    max_tokens: Math.min(8000, truncated.tokensIfAll),
  });

  assert.equal(full.omittedCount, 0, "Re-querying with max_tokens=tokensIfAll must fit all candidates");
  assert.equal("tokensIfAll" in full, false, "Untruncated re-query must omit tokensIfAll");
  assert.ok(
    full.tokensUsed <= truncated.tokensIfAll,
    `Expected full tokensUsed (${full.tokensUsed}) <= tokensIfAll (${truncated.tokensIfAll})`
  );
});

test("tokensIfAll stays inside max_tokens envelope budget across tight limits and mismatch notice", async (t) => {
  const root = tempRoot(t, "rex-tokens-if-all-");
  const project = path.join(root, "proj");
  fs.mkdirSync(project);
  const env = { REX_MEMORY_DIR: path.join(root, "data") };
  const base = { project_path: project };
  const cost = await estimator();

  await session({ ...env, REX_EMBEDDING_DIMS: "384" }, ({ call }) =>
    call("memory_store", {
      ...base,
      entries: Array.from({ length: 5 }, (_, i) =>
        fact(
          `Database decision ${i + 1} regarding Postgres migration, sqlite-vec dimensions, and index safety during startup.`,
          { topic_key: `db.decision_${i + 1}` }
        )
      ),
    })
  );

  for (const [label, extraEnv] of [
    ["ok", { REX_EMBEDDING_DIMS: "384" }],
    ["mismatch_dims", { REX_EMBEDDING_DIMS: "768" }],
  ]) {
    await session({ ...env, ...extraEnv }, async ({ client }) => {
      for (const limit of [100, 130, 180, 300]) {
        for (const expectedHit of [false, true]) {
          const raw = await client.callTool({
            name: "memory_retrieve",
            arguments: { ...base, query: `Database decision sqlite-vec migration ${label} ${limit}`, max_tokens: limit },
          });
          const payload = parseToolJson(raw);
          assert.equal(payload.cacheHit, expectedHit, `${label} limit=${limit}`);
          assert.ok(
            cost(payload) <= payload.tokensUsed && payload.tokensUsed <= limit,
            `${label} limit=${limit} hit=${expectedHit}: est=${cost(payload)}, reported=${payload.tokensUsed}`
          );
          if (payload.omittedCount > 0 && "tokensIfAll" in payload) {
            assert.equal(Number.isInteger(payload.tokensIfAll), true);
            assert.ok(payload.tokensIfAll > limit);
          }
          if (payload.omittedCount === 0) {
            assert.equal("tokensIfAll" in payload, false);
          }
        }
      }
    });
  }
});
