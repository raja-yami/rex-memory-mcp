import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { parseToolJson } from "./helpers.mjs";
test("BM25-only tokenization matches mid-delimiter identifiers, special-symbol queries, and auto-migrates legacy FTS5 tables", async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rex-fts5-reg-"));
  const repoDir = path.join(tempRoot, "CodeIdentRepo");
  const legacyRepoDir = path.join(tempRoot, "LegacyFtsRepo");
  const dataDir = path.join(tempRoot, "data");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(legacyRepoDir, { recursive: true });

  const makeClient = async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve("dist/index.js")],
      env: {
        ...process.env,
        REX_MEMORY_DIR: dataDir,
        REX_EMBEDDING_MODE: "bm25-only",
      },
      stderr: "pipe",
    });
    const c = new Client({ name: "rex-fts5-tester", version: "1.0.0" });
    await c.connect(transport);
    return c;
  };

  const client = await makeClient();

  let clientClosed = false;
  const closeInitialClient = async () => {
    if (!clientClosed) {
      clientClosed = true;
      await client.close();
    }
  };

  t.after(async () => {
    await closeInitialClient();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  // Store entries where 'tsup' ONLY appears inside delimited topic_key and mid-path file_paths
  await client.callTool({
    name: "memory_store",
    arguments: {
      project_path: repoDir,
      entries: [
        {
          content: "Keep sqlite-vec and onnxruntime-* marked external during CLI bundling.",
          tier: "procedural",
          topic_key: "build.tsup_externals",
          file_paths: ["src/core/tsup.config.ts"],
          source_authority: "verified_code",
        },
        {
          content: "Uses built-in node:sqlite storage engine with WAL concurrency.",
          tier: "semantic",
          topic_key: "storage.engine",
          file_paths: ["foo-bar/baz.ts"],
          source_authority: "verified_code",
        },
        {
          content: "Route all diagnostic logs exclusively to stderr stream.",
          tier: "procedural",
          topic_key: "runtime.stdio_safety",
          file_paths: ["src/core/logger.ts"],
          source_authority: "user_explicit",
        },
      ],
    },
  });

  // 1. Single-word query 'tsup' without active_files must hit build.tsup_externals / src/core/tsup.config.ts at #1
  for (const q of ["tsup", "tsup.config.ts", "build.tsup_externals", "sqlite-vec"]) {
    const res = parseToolJson(
      await client.callTool({
        name: "memory_retrieve",
        arguments: {
          project_path: repoDir,
          query: q,
          max_tokens: 400,
        },
      })
    );
    assert.ok(res.items.length >= 1, `Expected BM25 match for query '${q}'`);
    assert.equal(
      res.items[0].topicKey,
      "build.tsup_externals",
      `Expected top hit 'build.tsup_externals' for query '${q}', got '${res.items[0].topicKey}'`
    );
  }

  // 2. Hostile punctuation, colons, slashes, unbalanced quotes, and FTS operators never throw syntax error
  const hostileQuery = `node:sqlite "foo-bar/baz.ts" 'unclosed (paren) [bracket] * : ?!`;
  const specialRes = parseToolJson(
    await client.callTool({
      name: "memory_retrieve",
      arguments: {
        project_path: repoDir,
        query: hostileQuery,
        max_tokens: 400,
      },
    })
  );
  assert.ok(specialRes.items.length >= 1);
  assert.equal(specialRes.items[0].topicKey, "storage.engine");

  // 3. Prepare legacyRepoDir to test automatic FTS5 migration from v0/v1 `tokenchars '_.-/'`
  // memory_status no longer creates the database, so open it for writing with a real prune first.
  parseToolJson(await client.callTool({ name: "memory_prune", arguments: { project_path: legacyRepoDir } }));
  const legacyStatus = parseToolJson(
    await client.callTool({
      name: "memory_status",
      arguments: { project_path: legacyRepoDir },
    })
  );
  await closeInitialClient();

  // Downgrade legacyRepoDir's memory.db to legacy FTS5 schema (user_version = 0 + tokenchars '_.-/')
  const rawDb = new DatabaseSync(legacyStatus.dbPath);
  const nowIso = new Date().toISOString();
  rawDb.exec(`
    DROP TABLE IF EXISTS memories_fts;
    CREATE VIRTUAL TABLE memories_fts USING fts5(
      memory_id UNINDEXED,
      topic_key,
      symbols_text,
      file_paths_text,
      tags_text,
      content,
      tokenize = "unicode61 tokenchars '_.-/'"
    );
    PRAGMA user_version = 0;
  `);
  rawDb
    .prepare(
      `INSERT INTO memories (
        id, repo_id, session_id, tier, status, topic_key, content, content_hash,
        token_count, source_authority, validity_score, conflict_flagged,
        file_paths_json, symbols_json, tags_json, embedding_status, access_count,
        created_at, updated_at
      ) VALUES (?, ?, NULL, 'procedural', 'active', 'build.tsup_externals', ?, 'legacy_hash_1', 20, 'verified_code', 0.95, 0, ?, '[]', '[]', 'skipped', 0, ?, ?)`
    )
    .run(
      "mem_legacy_1",
      legacyStatus.repoId,
      "Legacy entry stored before FTS5 tokenizer upgrade.",
      JSON.stringify(["src/core/tsup.config.ts"]),
      nowIso,
      nowIso
    );
  rawDb
    .prepare(
      `INSERT INTO memories_fts (memory_id, topic_key, symbols_text, file_paths_text, tags_text, content)
       VALUES ('mem_legacy_1', 'build.tsup_externals', '', 'src/core/tsup.config.ts', '', 'Legacy entry stored before FTS5 tokenizer upgrade.')`
    )
    .run();

  // Confirm legacy FTS5 fails to match standalone '"tsup"*' before migration
  const preMigrationHits = rawDb
    .prepare(`SELECT memory_id FROM memories_fts WHERE memories_fts MATCH '"tsup"*'`)
    .all();
  assert.equal(preMigrationHits.length, 0);
  rawDb.close();

  // Reconnect MCP server: SqliteStorageAdapter must detect legacy FTS5, rebuild it, and bump user_version = 3
  const migratedClient = await makeClient();
  t.after(async () => {
    await migratedClient.close();
  });

  const migratedRetrieve = parseToolJson(
    await migratedClient.callTool({
      name: "memory_retrieve",
      arguments: {
        project_path: legacyRepoDir,
        query: "tsup",
        max_tokens: 400,
      },
    })
  );
  assert.equal(migratedRetrieve.items.length, 1);
  assert.equal(migratedRetrieve.items[0].id, "mem_legacy_1");
  await migratedClient.close();

  const checkDb = new DatabaseSync(legacyStatus.dbPath);
  const verRow = checkDb.prepare("PRAGMA user_version").get();
  const ddlRow = checkDb
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memories_fts'`)
    .get();
  checkDb.close();

  assert.equal(Number(verRow.user_version), 3);
  assert.equal(/tokenchars/i.test(String(ddlRow.sql)), false);
});

