import assert from "node:assert/strict";
import test from "node:test";
import { fixture, fact, session, tempRoot } from "./helpers.mjs";

// The annotations are a contract with MCP clients, which may skip confirmation for read-only tools.
// memory_status is only allowed to claim readOnlyHint because tests/readonly-adapter.test.mjs and
// tests/readonly-inspection.test.mjs prove that it writes nothing.
const EXPECTED = {
  memory_store: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  // memory_retrieve increments access_count and may create or migrate the database on first use, so it is not read-only.
  memory_retrieve: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  memory_resolve_conflict: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  // dry_run: false writes, so the tool cannot be read-only. dry_run: true is described instead.
  memory_prune: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  memory_status: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

async function listTools(t) {
  const root = tempRoot(t);
  const { result } = await session({ REX_MEMORY_DIR: root }, ({ client }) => client.listTools());
  return Object.fromEntries(result.tools.map((tool) => [tool.name, tool]));
}

test("Tool annotations match the tested behavior", async (t) => {
  const tools = await listTools(t);
  assert.deepEqual(Object.keys(tools).sort(), Object.keys(EXPECTED).sort());
  for (const [name, expected] of Object.entries(EXPECTED)) {
    assert.deepEqual(tools[name].annotations, expected, name);
  }
});

test("memory_prune describes what dry_run does and does not do", async (t) => {
  const { memory_prune: prune } = await listTools(t);
  assert.match(prune.description, /dry_run=false[^.]*writes/i);
  assert.match(prune.description, /not read-only/i);
  assert.match(prune.description, /dry_run=true[^.]*read-only connection/i);
  assert.match(prune.description, /creates no database/i);
});

test("memory_status describes its read-only behavior", async (t) => {
  const { memory_status: status } = await listTools(t);
  assert.match(status.description, /never creates, migrates or writes a database/i);
  assert.match(status.description, /not_initialized/);
  assert.match(status.description, /migrationPending/);
});

test("retrieving a hit with two uncached queries increments access_count twice", async (t) => {
  const { store, run, db } = await fixture(t);
  await store(fact("Quasar routing follows the project dispatch table."));
  const counter = db.prepare("SELECT access_count FROM memories");
  assert.equal(counter.get().access_count, 0);
  for (const expected of [1, 2]) {
    await run("memory_retrieve", { query: expected === 1 ? "Quasar routing" : "Quasar dispatch" });
    assert.equal(counter.get().access_count, expected);
  }
});

test("MCP language guidance follows profile for instructions, tools and fields", async t => {
  for (const [profile, mode, multilingual] of [
    ["default", "bm25-only", false],
    ["multilingual-e5-small", "bm25-only", false],
    ["multilingual-e5-small", "onnx", true],
  ]) {
    const root = tempRoot(t);
    const { stderr } = await session({ REX_MEMORY_DIR: root, REX_EMBEDDING_PROFILE: profile, REX_EMBEDDING_MODE: mode, REX_OFFLINE_ONLY: "1" }, async ({ client, call }) => {
      const tools = JSON.stringify((await client.listTools()).tools);
      for (const text of [client.getInstructions(), tools]) {
        if (!multilingual) {
          assert.match(text, /technical English/);
          assert.doesNotMatch(text, /Indonesian/);
        }
        else {
          assert.match(text, /Indonesian, English or mixed/);
          assert.match(text, /exact inflected forms or English terms/);
          assert.doesNotMatch(text, /technical English|regardless of|English audit|English entry/);
        }
      }
      if (multilingual) {
        const project_path = tempRoot(t);
        const content = "Simpan hasil build di folder lokal";
        await call("memory_store", { project_path, entries: [{ content, tier: "semantic" }] });
        const result = await call("memory_retrieve", { project_path, query: "hasil build" });
        assert.equal(result.items[0].content, content);
      }
    });
    assert.doesNotMatch(stderr(), /technical English/);
  }
});
