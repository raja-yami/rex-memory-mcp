import assert from "node:assert/strict";
import test from "node:test";
import { fact, fixture, parseToolJson, registerSourceModules } from "./helpers.mjs";
registerSourceModules();
test("MCP rejects malformed paths, IDs, control characters, untrimmed blanks and invalid tiers", async (t) => {
  const { fail, db } = await fixture(t);
  for (const input of [fact("   "), fact("a\0b"), fact("abc", { file_paths: ["src/../outside.ts"] }),
    fact("abc", { supersedes_ids: ["bad id"] }), fact("abc", { tags: ["bad\0tag"] })]) {
    await fail("memory_store", { entries: [input] });
  }
  for (const args of [{ query: "  x " }, { query: "ab\0c" }, { tiers: ["semantic", "semantic"] },
    { tiers: Array(5).fill("working") }, { max_tokens: 8001 }, { max_tokens: 99 },
    { active_files: ["..\\outside.ts"] }]) {
    await fail("memory_retrieve", { query: "valid", ...args });
  }
  await fail("memory_status", { project_path: "x".repeat(4097) });
  await fail("memory_prune", { project_path: "bad\0path" });
  await fail("memory_resolve_conflict", {
    resolution: "keep_winner", winning_id: "mem_" + "a".repeat(100), losing_ids: ["mem_target"],
  });
  assert.equal(db.prepare("SELECT count(*) n FROM memories").get().n, 0);
});

test("Complete retrieval JSON respects the budget with 25 paths, symbols, escapes and warnings", async (t) => {
  const { estimateTokens } = await import("../src/core/token-budget.ts");
  const { store, call } = await fixture(t);
  await store(fact('Budget "sentinel"\nUnicode 東京', {
    file_paths: Array.from({ length: 25 }, (_, i) => "src/" + i + "x".repeat(245) + ".ts"),
    symbols: Array.from({ length: 25 }, (_, i) => "Symbol" + i + "x".repeat(100)),
    topic_key: "cost", source_authority: "user_explicit",
  }), fact("Other decision", { topic_key: "cost" }));
  for (const limit of [100, 250, 500, 8000]) {
    for (const hit of [false, true]) {
      const raw = await call("memory_retrieve", { query: "sentinel", max_tokens: limit });
      const result = parseToolJson(raw);
      assert.equal(result.cacheHit, hit);
      assert.ok(estimateTokens(raw.content[0].text) <= result.tokensUsed);
      assert.ok(result.tokensUsed <= limit);
      if (limit >= 250) {
        assert.ok(result.items[0].conflictWarning);
        if (limit === 250) assert.ok(result.items[0].filePaths.length < 25);
        if (limit === 8000) assert.equal(result.items[0].filePaths.length, 25);
      }
    }
  }
});

