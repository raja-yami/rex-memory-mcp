import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Same stdio client pattern as tests/pipeline.test.mjs, with a configurable
// REX_EMBEDDING_DIMS. Test files are not modules to import from, so the small
// helpers are repeated here.
async function withSession(env, fn) {
  const client = new Client({ name: "dimension-tester", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve("dist/index.js")],
    env: { ...process.env, REX_EMBEDDING_MODE: "bm25-only", ...env },
    stderr: "pipe",
  }));
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

function parseToolJson(toolResult) {
  assert.notEqual(toolResult.isError, true, `MCP tool returned error: ${JSON.stringify(toolResult)}`);
  const textBlock = toolResult.content.find((c) => c.type === "text");
  assert.ok(textBlock, "Expected text block in MCP tool response");
  return JSON.parse(textBlock.text);
}

test("memory_status reports the actual vector index dimensions and flags a configuration mismatch", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rex-dims-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectPath = path.join(root, "RepoDims");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(projectPath, { recursive: true });

  const status = (dims) =>
    withSession({ REX_MEMORY_DIR: dataDir, REX_EMBEDDING_DIMS: String(dims) }, async (client) => {
      // memory_status no longer creates the database, so open it for writing with a real prune first.
      parseToolJson(await client.callTool({ name: "memory_prune", arguments: { project_path: projectPath } }));
      return parseToolJson(await client.callTool({ name: "memory_status", arguments: { project_path: projectPath } }));
    });

  const first = await status(384);
  assert.equal(first.embeddingEngine.dimensions, 384, "setup: first session should report 384");
  const second = await status(768);

  const db = new DatabaseSync(second.dbPath, { readOnly: true });
  let ddl;
  try {
    ddl = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'memories_vec'").get()?.sql;
  } finally {
    db.close();
  }
  assert.ok(ddl, "setup: memories_vec table definition not found in sqlite_master");
  const match = /embedding\s+float\[(\d+)\]/i.exec(ddl);
  assert.ok(match, `setup: cannot parse embedding dimension from DDL: ${ddl}`);
  const actual = Number(match[1]);
  const configured = second.embeddingEngine.dimensions;
  const engine = second.embeddingEngine;

  assert.equal(configured, 768, "setup: second session is configured for 768");
  assert.equal(
    engine.indexDimensions,
    actual,
    `memory_status reported indexDimensions=${engine.indexDimensions} but the vector index is float[${actual}]`,
  );
  assert.equal(
    engine.indexStatus,
    "mismatch_dims",
    `configured dimensions=${configured} differ from the index float[${actual}], but indexStatus=${engine.indexStatus}`,
  );
});