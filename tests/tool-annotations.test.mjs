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
