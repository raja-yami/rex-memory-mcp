import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import * as nodeModule from "node:module";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("End-to-end Rex Memory MCP: repo isolation, conflict resolution, multi-window data_version sync, token budget, and stdio JSON-RPC", async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rex-memory-test-"));
  const repoADir = path.join(tempRoot, "RepoAlpha");
  const repoBDir = path.join(tempRoot, "RepoBeta");
  const dataDir = path.join(tempRoot, "data");
  fs.mkdirSync(repoADir, { recursive: true });
  fs.mkdirSync(repoBDir, { recursive: true });

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve("dist/index.js")],
    env: {
      ...process.env,
      REX_MEMORY_DIR: dataDir,
      REX_EMBEDDING_MODE: "bm25-only",
      REX_LOG_LEVEL: "info",
    },
    stderr: "pipe",
  });

  const client = new Client({
    name: "rex-integration-tester",
    version: "1.0.0",
  });

  await client.connect(transport);
  t.after(async () => {
    await client.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  // 1. Verify MCP tool & resource contracts
  const { tools } = await client.listTools();
  const toolNames = tools.map((tool) => tool.name).sort();
  assert.deepEqual(toolNames, [
    "memory_prune",
    "memory_resolve_conflict",
    "memory_retrieve",
    "memory_status",
    "memory_store",
  ]);

  const { resources } = await client.listResources();
  const resourceUris = resources.map((r) => r.uri).sort();
  assert.deepEqual(resourceUris, [
    "memory://current/conflicts",
    "memory://current/overview",
  ]);

  // 2. Verify Windows case-insensitive RepoResolver produces identical repo_id
  const statusUpper = parseToolJson(await client.callTool({
    name: "memory_status",
    arguments: { project_path: process.platform === "win32" ? repoADir.toUpperCase() : repoADir },
  }));
  if (process.platform === "win32") {
    const statusLower = parseToolJson(await client.callTool({
      name: "memory_status",
      arguments: { project_path: repoADir.toLowerCase() + path.sep },
    }));
    assert.equal(statusUpper.repoId, statusLower.repoId);
  }
  assert.equal(statusUpper.sqliteVecEnabled, true);

  // 3. Store memories in Repo A & Repo B and verify strict per-repo isolation
  const storeRepoA = parseToolJson(
    await client.callTool({
      name: "memory_store",
      arguments: {
        project_path: repoADir,
        session_id: "sess-1",
        entries: [
          {
            content: "Use Postgres database driver for primary persistence in RepoAlpha.",
            tier: "semantic",
            topic_key: "db.driver",
            file_paths: ["src/db/client.ts"],
            symbols: ["DatabaseClient"],
            source_authority: "verified_code",
          },
          {
            content: "Never write debug logs to stdout in MCP stdio servers; always use stderr.",
            tier: "procedural",
            topic_key: "mcp.stdio_logging",
            file_paths: ["src/core/logger.ts"],
            source_authority: "user_explicit",
          },
        ],
      },
    })
  );
  assert.equal(storeRepoA.stored.length, 2);
  const initialDbPlanId = storeRepoA.stored[0].id;

  await client.callTool({
    name: "memory_store",
    arguments: {
      project_path: repoBDir,
      entries: [
        {
          content: "RepoBeta uses GraphQL Apollo gateway with Redis caching.",
          tier: "semantic",
          topic_key: "api.gateway",
          source_authority: "user_explicit",
        },
      ],
    },
  });

  const retrieveFromA = parseToolJson(
    await client.callTool({
      name: "memory_retrieve",
      arguments: {
        project_path: repoADir,
        query: "GraphQL Apollo Redis database persistence",
        max_tokens: 800,
      },
    })
  );
  assert.equal(
    retrieveFromA.items.some((item) => item.content.includes("RepoBeta")),
    false,
    "Cross-repository memory leak must never occur"
  );

  // 4. Plan change: same topic_key with higher authority automatically supersedes old plan
  const supersedeRes = parseToolJson(
    await client.callTool({
      name: "memory_store",
      arguments: {
        project_path: repoADir,
        entries: [
          {
            content: "Replaced Postgres with built-in node:sqlite and sqlite-vec for zero-config local storage.",
            tier: "semantic",
            topic_key: "db.driver",
            file_paths: ["src/storage/sqlite/sqlite-adapter.ts"],
            source_authority: "user_explicit",
          },
        ],
      },
    })
  );
  assert.equal(supersedeRes.stored[0].action, "superseded_existing");
  assert.deepEqual(supersedeRes.stored[0].supersededIds, [initialDbPlanId]);

  const activeDbRetrieve = parseToolJson(
    await client.callTool({
      name: "memory_retrieve",
      arguments: {
        project_path: repoADir,
        query: "database storage driver sqlite Postgres",
        max_tokens: 800,
      },
    })
  );
  assert.equal(
    activeDbRetrieve.items.some((i) => i.id === initialDbPlanId),
    false,
    "Superseded memory must be excluded from active retrieval"
  );
  assert.equal(
    activeDbRetrieve.items.some((i) => i.content.includes("node:sqlite")),
    true
  );

  // 5. Authority guard: lower-authority agent_inferred note cannot silently overwrite user_explicit
  const conflictStore = parseToolJson(
    await client.callTool({
      name: "memory_store",
      arguments: {
        project_path: repoADir,
        entries: [
          {
            content: "Maybe switch db.driver back to external MongoDB cluster.",
            tier: "semantic",
            topic_key: "db.driver",
            source_authority: "agent_inferred",
          },
        ],
      },
    })
  );
  assert.equal(conflictStore.conflicts.length, 1);
  assert.equal(conflictStore.conflicts[0].reason, "authority_mismatch");

  // Resolve conflict in favor of the authoritative SQLite memory
  const resolveRes = parseToolJson(
    await client.callTool({
      name: "memory_resolve_conflict",
      arguments: {
        project_path: repoADir,
        winning_id: supersedeRes.stored[0].id,
        losing_ids: [conflictStore.stored[0].id],
        resolution: "keep_winner",
        reason: "Confirmed local-first SQLite architecture",
      },
    })
  );
  assert.equal(resolveRes.activeId, supersedeRes.stored[0].id);

  // 6. Strict max_tokens budget enforcement
  const tightBudgetRes = parseToolJson(
    await client.callTool({
      name: "memory_retrieve",
      arguments: {
        project_path: repoADir,
        query: "sqlite stderr logging driver",
        max_tokens: 110,
      },
    })
  );
  assert.ok(
    tightBudgetRes.tokensUsed <= 110,
    `Expected tokensUsed (${tightBudgetRes.tokensUsed}) <= 110`
  );

  // 7. Multi-window SQLite PRAGMA data_version cache invalidation test
  // First prime the query cache
  const beforeExternalWrite = parseToolJson(
    await client.callTool({
      name: "memory_retrieve",
      arguments: {
        project_path: repoADir,
        query: "external window hotfix token",
        max_tokens: 600,
      },
    })
  );
  const countBefore = beforeExternalWrite.items.length;

  // Simulate a second IDE window writing directly to the same memory.db
  const externalDb = new DatabaseSync(statusUpper.dbPath);
  const nowIso = new Date().toISOString();
  externalDb
    .prepare(
      `INSERT INTO memories (
        id, repo_id, session_id, tier, status, topic_key, content, content_hash,
        token_count, source_authority, validity_score, conflict_flagged,
        file_paths_json, symbols_json, tags_json, embedding_status, access_count,
        created_at, updated_at
      ) VALUES (?, ?, NULL, 'semantic', 'active', 'auth.hotfix', ?, 'ext_hash_1', 18, 'user_explicit', 1.0, 0, '[]', '[]', '[]', 'pending', 0, ?, ?)`
    )
    .run(
      "mem_external_win2",
      statusUpper.repoId,
      "External window hotfix token rotation rule added from sibling IDE.",
      nowIso,
      nowIso
    );
  externalDb
    .prepare(
      `INSERT INTO memories_fts (memory_id, topic_key, symbols_text, file_paths_text, tags_text, content)
       VALUES ('mem_external_win2', 'auth.hotfix', '', '', '', 'External window hotfix token rotation rule added from sibling IDE.')`
    )
    .run();
  externalDb.close();

  const afterExternalWrite = parseToolJson(
    await client.callTool({
      name: "memory_retrieve",
      arguments: {
        project_path: repoADir,
        query: "external window hotfix token",
        max_tokens: 600,
      },
    })
  );
  assert.equal(afterExternalWrite.cacheHit, false, "Cache must invalidate when PRAGMA data_version changes");
  assert.ok(afterExternalWrite.items.length > countBefore || afterExternalWrite.items.some((i) => i.id === "mem_external_win2"));

  // 8. Episodic cluster consolidation discovery via memory_prune & MCP Resource read
  await client.callTool({
    name: "memory_store",
    arguments: {
      project_path: repoADir,
      entries: [
        {
          content: "Encountered SQLITE_BUSY during rapid parallel writes in sqlite-adapter.ts.",
          tier: "episodic",
          topic_key: "bug.sqlite_busy",
          file_paths: ["src/storage/sqlite/sqlite-adapter.ts"],
        },
        {
          content: "Tried synchronous retry loop in sqlite-adapter.ts but latency spiked.",
          tier: "episodic",
          topic_key: "bug.sqlite_busy",
          file_paths: ["src/storage/sqlite/sqlite-adapter.ts"],
        },
        {
          content: "Fixed SQLITE_BUSY cleanly using PRAGMA busy_timeout = 5000 and BEGIN IMMEDIATE.",
          tier: "episodic",
          topic_key: "bug.sqlite_busy",
          file_paths: ["src/storage/sqlite/sqlite-adapter.ts"],
        },
      ],
    },
  });

  const prunePreview = parseToolJson(
    await client.callTool({
      name: "memory_prune",
      arguments: {
        project_path: repoADir,
        strategy: "prepare_consolidation",
        dry_run: true,
      },
    })
  );
  assert.equal(prunePreview.consolidationCandidates.length, 1);
  assert.equal(prunePreview.consolidationCandidates[0].clusterKey, "bug.sqlite_busy");
  assert.equal(prunePreview.consolidationCandidates[0].episodicIds.length, 3);

  const overviewResource = await client.readResource({ uri: "memory://current/overview" });
  const overviewJson = JSON.parse(overviewResource.contents[0].text);
  assert.ok(typeof overviewJson.repo_id === "string" && overviewJson.repo_id.length > 0);
});

test("Non-blocking ONNX mode serves immediately via BM25 fallback without timing out stdio", async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rex-onnx-nonblock-"));
  const repoDir = path.join(tempRoot, "FastProject");
  const dataDir = path.join(tempRoot, "data");
  fs.mkdirSync(repoDir, { recursive: true });

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve("dist/index.js")],
    env: {
      ...process.env,
      REX_MEMORY_DIR: dataDir,
      REX_EMBEDDING_MODE: "onnx",
    },
    stderr: "pipe",
  });

  const client = new Client({ name: "rex-nonblock-tester", version: "1.0.0" });
  await client.connect(transport);
  t.after(async () => {
    await client.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const startMs = Date.now();
  const storeRes = parseToolJson(
    await client.callTool({
      name: "memory_store",
      arguments: {
        project_path: repoDir,
        entries: [
          {
            content: "Non-blocking ONNX mode defers vector embedding while model initializes in background.",
            tier: "semantic",
            topic_key: "arch.embedding_nonblocking",
          },
        ],
      },
    })
  );
  const elapsedMs = Date.now() - startMs;

  assert.equal(storeRes.stored.length, 1);
  assert.ok(elapsedMs < 3000, `Expected non-blocking store (<3000ms), took ${elapsedMs}ms`);

  const retrieveRes = parseToolJson(
    await client.callTool({
      name: "memory_retrieve",
      arguments: {
        project_path: repoDir,
        query: "non-blocking ONNX vector embedding background",
        max_tokens: 500,
      },
    })
  );
  assert.equal(retrieveRes.items.length, 1);
  assert.equal(retrieveRes.items[0].topicKey, "arch.embedding_nonblocking");
});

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

  // Reconnect MCP server: SqliteStorageAdapter must detect legacy FTS5, rebuild it, and bump user_version = 2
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

  assert.equal(Number(verRow.user_version), 2);
  assert.equal(/tokenchars/i.test(String(ddlRow.sql)), false);
});

function parseToolJson(toolResult) {
  assert.notEqual(toolResult.isError, true, `MCP tool returned error: ${JSON.stringify(toolResult)}`);
  const textBlock = toolResult.content.find((c) => c.type === "text");
  assert.ok(textBlock, "Expected text block in MCP tool response");
  return JSON.parse(textBlock.text);
}

// Exercise the real stdio server against a private database per test.
async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rex-integrity-"));
  const clients = [];
  const connections = [];
  t.after(async () => {
    for (const db of connections) db.close();
    await Promise.all(clients.map((client) => client.close()));
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function connect() {
    const client = new Client({ name: "integrity-tests", version: "1" });
    clients.push(client);
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve("dist/index.js")],
      cwd: root,
      env: { ...process.env, REX_MEMORY_DIR: path.join(root, "data"), REX_EMBEDDING_MODE: "bm25-only" },
      stderr: "pipe",
    }));
    const call = (name, args = {}) => client.callTool({ name, arguments: args });
    const run = async (name, args) => parseToolJson(await call(name, args));
    const store = async (...entries) => (await run("memory_store", { entries })).stored;
    return { client, call, run, store };
  }

  const first = await connect();
  const status = await first.run("memory_status");
  assert.ok(path.resolve(status.dbPath).startsWith(path.resolve(root) + path.sep));
  const db = new DatabaseSync(status.dbPath);
  connections.push(db);
  const row = (id) => db.prepare("SELECT * FROM memories WHERE id = ?").get(id);
  const fail = async (name, args, pattern) => {
    const result = await first.call(name, args);
    assert.equal(result.isError, true, JSON.stringify(result));
    if (pattern) assert.match(result.content[0].text, pattern);
  };
  return { ...first, db, row, fail, connect, status };
}

const fact = (content, extra = {}) => ({ content, tier: "semantic", ...extra });

test("Explicit supersede checks all IDs and authority, including on duplicate content", async (t) => {
  const { store, fail, row } = await fixture(t);
  const [strong, weak] = await store(fact("Protected rule", { source_authority: "user_explicit" }), fact("Draft rule"));
  for (const content of ["Different rule", "Draft rule"]) {
    await fail("memory_store", { entries: [fact(content, { supersedes_ids: [weak.id, strong.id] })] }, /authority/);
  }
  await fail("memory_store", { entries: [fact("Unknown target", { supersedes_ids: ["mem_missing"] })] }, /active/);
  assert.equal(row(strong.id).status, "active");
  assert.equal(row(weak.id).status, "active");
  await store(fact("Better rule", { supersedes_ids: [weak.id], source_authority: "verified_code" }));
  await fail("memory_store", { entries: [fact("Late revision", { supersedes_ids: [weak.id] })] }, /active/);
});

test("keep_winner validates every participant and rolls back a late edge failure", async (t) => {
  const { store, fail, row, db, run } = await fixture(t);
  const [winner, loser, inactive] = await store(
    fact("Strong rule", { topic_key: "rule", source_authority: "user_explicit" }),
    fact("Weak rule", { topic_key: "rule" }), fact("Not current"));
  const resolve = "memory_resolve_conflict";
  await run(resolve, { resolution: "invalidate_all", losing_ids: [inactive.id] });
  const valid = { resolution: "keep_winner", winning_id: winner.id, losing_ids: [loser.id] };
  const auditCount = () => db.prepare("SELECT count(*) n FROM memory_audit_log").get().n;
  const before = auditCount();
  for (const id of ["mem_missing", inactive.id]) {
    await fail(resolve, { ...valid, winning_id: id }, /active/);
    await fail(resolve, { ...valid, losing_ids: [loser.id, id] }, /active/);
  }
  db.exec("CREATE TRIGGER reject_edge BEFORE INSERT ON memory_edges BEGIN SELECT RAISE(ABORT,'edge failed'); END");
  await fail(resolve, valid, /edge failed/);
  assert.equal(row(loser.id).status, "active");
  assert.equal(row(winner.id).conflict_flagged, 1);
  assert.equal(auditCount(), before);
  db.exec("DROP TRIGGER reject_edge");
  const result = await run(resolve, valid);
  assert.equal(result.resolvedCount, 2);
  assert.equal(row(winner.id).conflict_flagged, 0);
  assert.equal(row(loser.id).superseded_by, winner.id);
  assert.equal(db.prepare("SELECT count(*) n FROM memory_edges WHERE edge_type = 'SUPERSEDES'").get().n, 1);
});

test("merge reuses a participant or external winner and also supports fresh content", async (t) => {
  const { store, run, row } = await fixture(t);
  const [a, b, c, d, other] = await store(...["Alpha", "Bravo", "Charlie", "Delta", "Outside"].map((s) => fact(s)));
  const merge = (ids, content) => run("memory_resolve_conflict", {
    resolution: "merge", losing_ids: ids, merged_content: content,
  });
  const first = await merge([a.id, b.id], "Alpha");
  assert.equal(first.activeId, a.id);
  assert.equal(first.resolvedCount, 1);
  assert.deepEqual(first.archivedIds, [b.id]);
  assert.equal(row(b.id).superseded_by, a.id);
  const second = await merge([c.id, d.id], "Outside");
  assert.equal(second.activeId, other.id);
  assert.deepEqual(second.archivedIds, [c.id, d.id]);
  assert.equal(row(other.id).status, "active");
  const third = await merge([other.id, a.id], "Fresh consolidated decision");
  assert.equal(row(third.activeId).status, "active");
  assert.equal(row(other.id).superseded_by, third.activeId);
  assert.equal(row(a.id).superseded_by, third.activeId);
});

test("SQL failure on entry two rolls back the first entry, FTS, graph and audit", async (t) => {
  const { db, fail, store } = await fixture(t);
  db.exec(`CREATE TRIGGER reject_second BEFORE INSERT ON memory_audit_log
    WHEN (SELECT content FROM memories WHERE id = NEW.memory_id) = 'Second'
    BEGIN SELECT RAISE(ABORT,'second failed'); END`);
  await fail("memory_store", { entries: [fact("First", { file_paths: ["src/test.ts"] }), fact("Second")] }, /second failed/);
  for (const table of ["memories", "memories_fts", "entities", "memory_entities", "memory_edges", "memory_audit_log"]) {
    assert.equal(db.prepare("SELECT count(*) n FROM " + table).get().n, 0, table);
  }
  assert.equal((await store(fact("First")))[0].action, "inserted");
});

test("Two MCP processes deduplicate concurrent writes and serialize same-topic revisions", async (t) => {
  const { db, store, connect } = await fixture(t);
  const second = await connect();
  await second.run("memory_status");
  const entry = fact("Concurrent fact");
  const [[a], [b]] = await Promise.all([store(entry), second.store(entry)]);
  assert.equal(a.id, b.id);
  assert.deepEqual([a.action, b.action].sort(), ["deduplicated", "inserted"]);
  assert.equal(db.prepare("SELECT count(*) n FROM memories WHERE status='active'").get().n, 1);
  const revision = (s) => fact(s, { topic_key: "revision" });
  await Promise.all([store(revision("Revision A")), second.store(revision("Revision B"))]);
  assert.equal(db.prepare("SELECT count(*) n FROM memories WHERE status='active' AND topic_key='revision'").get().n, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM memories WHERE status='superseded'").get().n, 1);
});

test("Expired records disappear from active queries, overview and dedup", async (t) => {
  const { store, run, db, client, row } = await fixture(t);
  const entry = fact("Expired sentinel");
  const [old] = await store(entry);
  db.prepare("UPDATE memories SET expires_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", old.id);
  const overview = await client.readResource({ uri: "memory://current/overview" });
  assert.deepEqual(JSON.parse(overview.contents[0].text).semantic, []);
  assert.equal((await run("memory_status")).countsByTier.semantic, 0);
  assert.deepEqual((await run("memory_retrieve", { query: "sentinel" })).items, []);
  const [fresh] = await store(entry);
  assert.equal(fresh.action, "inserted");
  assert.notEqual(fresh.id, old.id);
  assert.equal(row(old.id).status, "archived");
  assert.equal(row(fresh.id).status, "active");
});

test("Legacy active duplicates are repaired before creating the partial unique index", async (t) => {
  const { db, store, connect, row } = await fixture(t);
  const [weak, strong] = await store(fact("Old copy"), fact("Preferred copy", { source_authority: "user_explicit" }));
  db.exec("DROP INDEX idx_active_hash");
  db.prepare("UPDATE memories SET content_hash = ? WHERE id = ?").run(row(strong.id).content_hash, weak.id);
  const next = await connect();
  await next.run("memory_status");
  assert.equal(row(weak.id).status, "archived");
  assert.equal(row(strong.id).status, "active");
  assert.throws(() => db.prepare("UPDATE memories SET status='active' WHERE id=?").run(weak.id), /UNIQUE/);
});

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

// Load individual source modules for a controlled in-flight embedding and the
// production estimator. The CLI bundle intentionally exposes no test hooks.
function registerSourceModules() {
  if (nodeModule.registerHooks && process.features.typescript) {
    nodeModule.registerHooks({
      resolve(specifier, context, next) {
        if (context.parentURL?.endsWith(".ts") && specifier.startsWith(".") && specifier.endsWith(".js")) {
          specifier = specifier.slice(0, -3) + ".ts";
        }
        return next(specifier, context);
      },
    });
    return;
  }
  // Node 22.13 predates synchronous hooks and default type stripping.
  const loader = `
    import { stripTypeScriptTypes } from "node:module";
    import { readFile } from "node:fs/promises";
    export async function resolve(specifier, context, next) {
      if (context.parentURL?.endsWith(".ts") && specifier.startsWith(".") && specifier.endsWith(".js")) {
        specifier = specifier.slice(0, -3) + ".ts";
      }
      return next(specifier, context);
    }
    export async function load(url, context, next) {
      if (!url.endsWith(".ts")) return next(url, context);
      const source = stripTypeScriptTypes(await readFile(new URL(url), "utf8"));
      return { format: "module", source, shortCircuit: true };
    }`;
  nodeModule.register("data:text/javascript," + encodeURIComponent(loader), import.meta.url);
}
registerSourceModules();

test("Backfill finishing after supersede cannot restore a stale vector", async (t) => {
  const { SqliteStorageAdapter } = await import("../src/storage/sqlite/sqlite-adapter.ts");
  const { backfillPendingEmbeddings } = await import("../src/pipeline/stage5-prune.ts");
  const { status, store, row } = await fixture(t);
  const [old] = await store(fact("Pending embedding"));
  const adapter = new SqliteStorageAdapter({
    ...status, embeddingDims: 384, busyTimeoutMs: 5000, cacheSizeKib: 2000,
  });
  try {
    assert.equal(adapter.getStats().sqliteVecEnabled, true);
    const vector = new Float32Array(384);
    vector[0] = 1;
    const count = await backfillPendingEmbeddings(adapter, {
      isReady: () => true,
      async tryEmbedNonBlocking() {
        await store(fact("Replacement", { supersedes_ids: [old.id] }));
        return vector;
      },
    });
    assert.equal(count, 0);
    assert.equal(row(old.id).status, "superseded");
    assert.equal(row(old.id).embedding_blob, null);
    const [pending] = adapter.listPendingEmbeddings(1);
    assert.equal(adapter.updateEmbedding(pending.id, vector), true);
    assert.equal(adapter.updateEmbedding(pending.id, vector), false);
    assert.deepEqual(adapter.searchVector(vector, { limit: 10, includeHistory: true }).map((r) => r.memoryId), [pending.id]);
    assert.equal(row(pending.id).embedding_status, "ready");
  } finally {
    adapter.close();
  }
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

test("A failed vector batch restores the prior active row and its KNN index", async (t) => {
  const { SqliteStorageAdapter } = await import("../src/storage/sqlite/sqlite-adapter.ts");
  const { MemoryPipelineOrchestrator } = await import("../src/pipeline/orchestrator.ts");
  const { loadConfig } = await import("../src/config/env.ts");
  const { status, db, row } = await fixture(t);
  const adapter = new SqliteStorageAdapter({
    ...status, embeddingDims: 384, busyTimeoutMs: 5000, cacheSizeKib: 2000,
  });
  const vector = new Float32Array(384);
  vector[0] = 1;
  const pipeline = new MemoryPipelineOrchestrator({ ...loadConfig(), autoPruneWriteInterval: 25 }, {
    repoResolver: { resolve: () => status },
    storagePool: { withAdapter: (_, use) => use(adapter), closeAll: () => adapter.close() },
    embeddingProvider: {
      isReady: () => true,
      tryEmbedNonBlocking: async () => vector,
      dispose: async () => {},
    },
  });
  try {
    const original = await pipeline.storeBatch({ entries: [fact("Original")] });
    const id = original.stored[0].id;
    db.exec(`CREATE TRIGGER reject_vector BEFORE INSERT ON memory_audit_log
      WHEN (SELECT content FROM memories WHERE id = NEW.memory_id) = 'Fail vector'
      BEGIN SELECT RAISE(ABORT,'rollback vector'); END`);
    await assert.rejects(pipeline.storeBatch({
      entries: [fact("Alternative", { supersedesIds: [id] }), fact("Fail vector")],
    }), /rollback vector/);
    assert.equal(row(id).status, "active");
    assert.equal(db.prepare("SELECT count(*) n FROM memories").get().n, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM memories_fts").get().n, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM memory_edges").get().n, 0);
    assert.deepEqual(adapter.searchVector(vector, { limit: 10 }).map((r) => r.memoryId), [id]);
  } finally {
    await pipeline.shutdown();
  }
});

// Batch 2 lifecycle and recovery tests.
function tempWorkspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rex-lifecycle-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("Hot results expire at the earliest item TTL without a write or prune", async (t) => {
  const { store, run, db, row } = await fixture(t);
  const [old] = await store(fact("Temporary sentinel"), fact("Permanent sentinel"));
  const until = Date.now() + 500;
  db.prepare("UPDATE memories SET expires_at=? WHERE id=?").run(new Date(until).toISOString(), old.id);
  const query = () => run("memory_retrieve", { query: "sentinel" });
  assert.equal((await query()).items.length, 2);
  assert.equal((await query()).cacheHit, true);
  await delay(Math.max(0, until - Date.now() + 15));
  const fresh = await query();
  assert.equal(fresh.cacheHit, false);
  assert.deepEqual(fresh.items.map((i) => i.content), ["Permanent sentinel"]);
  assert.equal(row(old.id).status, "active");
});

test("A full pool waits for leases and eviction clears version state and write counters", async (t) => {
  const { loadConfig } = await import("../src/config/env.ts");
  const { MemoryPipelineOrchestrator } = await import("../src/pipeline/orchestrator.ts");
  const root = tempWorkspace(t);
  const config = { ...loadConfig(), reposDir: path.join(root, "data"), maxActiveRepos: 1, embeddingMode: "bm25-only" };
  const pipeline = new MemoryPipelineOrchestrator(config);
  const a = pipeline.repoResolver.resolve(path.join(root, "a"));
  const b = pipeline.repoResolver.resolve(path.join(root, "b"));
  const pool = pipeline.storagePool;
  const query = () => pipeline.retrieve({ projectPath: a.canonicalRoot, query: "sentinel", maxTokens: 500 });
  try {
    await pipeline.storeBatch({ projectPath: a.canonicalRoot, entries: [fact("Cached sentinel")] });
    await query();
    assert.equal((await query()).cacheHit, true);
    let entered = false;
    const gate = Promise.withResolvers();
    const held = pool.withAdapter(a, async (adapter) => {
      await gate.promise;
      assert.equal(adapter.getStats().countsByTier.semantic, 1);
      return adapter.connectionGeneration;
    });
    const queued = pool.withAdapter(b, () => { entered = true; });
    await delay(10);
    gate.resolve();
    assert.equal(entered, false);
    const generation = await held;
    await queued;
    assert.equal(entered, true);
    assert.equal(pipeline.hotCache.getStats().entries, 0);
    assert.equal(pipeline.hotCache.versionMap.has(a.repoId), false);
    assert.equal(pipeline.writeCounters.has(a.repoId), false);
    await pool.withAdapter(a, (adapter) => assert.ok(adapter.connectionGeneration > generation));
    assert.equal((await query()).cacheHit, false);
  } finally {
    await pipeline.shutdown();
  }
});

test("A concurrent commit during candidate selection prevents cache insertion", async (t) => {
  const { retrieveMemoriesTwoStage } = await import("../src/pipeline/stage6-retrieve.ts");
  const { HotMemoryCache } = await import("../src/storage/hot-cache.ts");
  const { SqliteStorageAdapter } = await import("../src/storage/sqlite/sqlite-adapter.ts");
  const { db, store, status } = await fixture(t);
  const [target] = await store(fact("Sentinel"));
  const adapter = new SqliteStorageAdapter({ ...status, embeddingDims: 384, busyTimeoutMs: 5000, cacheSizeKib: 2000 });
  const cache = new HotMemoryCache();
  const provider = { isReady: () => false, tryEmbedNonBlocking: async () => null };
  const read = adapter.getMemoriesByIds.bind(adapter);
  adapter.getMemoriesByIds = (ids) => {
    const rows = read(ids);
    db.prepare("UPDATE memories SET status='archived' WHERE id=?").run(target.id);
    return rows;
  };
  try {
    const query = () => retrieveMemoriesTwoStage({ query: "sentinel", maxTokens: 500 }, adapter, provider, cache);
    await query();
    assert.equal(cache.getStats().entries, 0);
    assert.deepEqual((await query()).items, []);
  } finally {
    adapter.close();
  }
});

test("Schema v2 recovers missing FTS from all records including history", async (t) => {
  const { db, store, connect, client } = await fixture(t);
  await store(fact("Sentinel legacy", { topic_key: "arch" }), fact("Sentinel current", { topic_key: "arch" }));
  await client.close();
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 2);
  db.exec("DROP TABLE memories_fts");
  const next = await connect();
  const result = await next.run("memory_retrieve", { query: "sentinel", include_history: true });
  assert.equal(result.items.length, 2);
  assert.equal(db.prepare("SELECT count(*) n FROM memories_fts").get().n, 2);
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 2);
});

test("Prune rolls back metadata on errors and invalidates committed work before failed backfill", async (t) => {
  const { SqliteStorageAdapter } = await import("../src/storage/sqlite/sqlite-adapter.ts");
  const { runPruneAndMaintenanceStage } = await import("../src/pipeline/stage5-prune.ts");
  const { db, store, status, row } = await fixture(t);
  const [expired, stale] = await store(fact("Expired"), fact("Stale", { tier: "episodic" }), fact("Pending"));
  const adapter = new SqliteStorageAdapter({ ...status, embeddingDims: 384, busyTimeoutMs: 5000, cacheSizeKib: 2000 });
  const old = "2001-01-01T00:00:00.000Z";
  db.prepare("UPDATE memories SET expires_at=? WHERE id=?").run(old, expired.id);
  db.prepare("UPDATE memories SET updated_at=? WHERE id=?").run(old, stale.id);
  db.exec(`CREATE TRIGGER block_decay BEFORE UPDATE OF status ON memories
    WHEN OLD.content = 'Stale' BEGIN SELECT RAISE(ABORT,'decay failed'); END`);
  let invalidations = 0;
  const prune = () => runPruneAndMaintenanceStage(adapter, {
    isReady: () => true,
    async tryEmbedNonBlocking() { throw new Error("backfill failed"); },
  }, { invalidateRepo: () => invalidations++ }, { strategy: "aggressive", dryRun: false });
  try {
    await assert.rejects(prune(), /decay failed/);
    assert.equal(row(expired.id).status, "active");
    assert.equal(invalidations, 0);
    db.exec("DROP TRIGGER block_decay");
    await assert.rejects(prune(), /backfill failed/);
    assert.equal(row(expired.id).status, "archived");
    assert.equal(row(stale.id).status, "archived");
    assert.equal(invalidations, 1);
  } finally {
    adapter.close();
  }
});

test("Shared clone and linked worktree identity follows commondir, port and remote case", async (t) => {
  const { RepoResolver, normalizeGitRemoteUrl, normalizeCanonicalPath } = await import("../src/core/repo-resolver.ts");
  const root = tempWorkspace(t);
  const clone = (name, remote) => {
    const dir = path.join(root, name);
    fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".git", "config"), '[remote "origin"]\n  url = ' + remote + '\n');
    return dir;
  };
  const main = clone("main", "https://example.test/Team/Project.git");
  const alias = clone("different", "git@example.test:Team/Project.git");
  const linked = path.join(root, "linked");
  const gitdir = path.join(main, ".git", "worktrees", "linked");
  fs.mkdirSync(linked);
  fs.mkdirSync(gitdir, { recursive: true });
  fs.writeFileSync(path.join(linked, ".git"), "gitdir: " + path.relative(linked, gitdir));
  fs.writeFileSync(path.join(gitdir, "commondir"), "../..\n");
  const shared = new RepoResolver({ shareGitWorktrees: true });
  const id = shared.resolve(main).repoId;
  assert.equal(shared.resolve(alias).repoId, id);
  assert.equal(shared.resolve(linked).repoId, id);
  const separate = new RepoResolver();
  assert.notEqual(separate.resolve(main).repoId, separate.resolve(linked).repoId);
  assert.equal(normalizeGitRemoteUrl("ssh://git@EXAMPLE.test:8022/Team/Project.git"), "example.test:8022/Team/Project");
  assert.notEqual(shared.resolve(clone("different-case", "https://example.test/team/project")).repoId, id);
  if (process.platform !== "win32") {
    assert.notEqual(normalizeCanonicalPath(path.join(root, "Foo")), normalizeCanonicalPath(path.join(root, "foo")));
  }
});

test("ONNX disposal during load releases the late pipeline without publishing ready", async (t) => {
  const { OnnxLocalEmbeddingProvider } = await import("../src/embeddings/onnx-provider.ts");
  const started = Promise.withResolvers();
  const loading = Promise.withResolvers();
  let disposed = 0;
  let ready = 0;
  const provider = new OnnxLocalEmbeddingProvider({
    modelId: "stub", dimensions: 2, modelsDir: tempWorkspace(t), idleTimeoutMs: 10,
    onReady: () => ready++,
    loadRuntime: async () => ({ env: {}, pipeline: () => { started.resolve(); return loading.promise; } }),
  });
  await provider.tryEmbedNonBlocking("start");
  await started.promise;
  const done = provider.dispose();
  loading.resolve({ dispose: () => disposed++ });
  await done;
  await delay(10);
  assert.equal(disposed, 1);
  assert.equal(ready, 0);
  assert.equal(provider.isReady(), false);
  assert.equal(await provider.tryEmbedNonBlocking("ignored"), null);
  assert.equal(provider.getState(), "disabled");
});

test("ONNX idle unload starts after the final overlapping inference", async (t) => {
  const { OnnxLocalEmbeddingProvider } = await import("../src/embeddings/onnx-provider.ts");
  const gate = Promise.withResolvers();
  let disposed = 0;
  const pipe = async (text) => {
    if (text === "slow") await gate.promise;
    return { data: [1, 0] };
  };
  pipe.dispose = () => disposed++;
  const provider = new OnnxLocalEmbeddingProvider({
    modelId: "stub", dimensions: 2, modelsDir: tempWorkspace(t), idleTimeoutMs: 20,
    loadRuntime: async () => ({ env: {}, pipeline: async () => pipe }),
  });
  await provider.warmupBlocking();
  const slow = provider.tryEmbedNonBlocking("slow");
  await provider.tryEmbedNonBlocking("fast");
  await delay(50);
  assert.equal(disposed, 0);
  gate.resolve();
  await slow;
  assert.equal(disposed, 0);
  await delay(50);
  assert.equal(disposed, 1);
  assert.equal(provider.getState(), "unloaded");
  await provider.dispose();
});

test("ONNX load failures back off before a new request retries", async (t) => {
  const { OnnxLocalEmbeddingProvider } = await import("../src/embeddings/onnx-provider.ts");
  let attempts = 0;
  const provider = new OnnxLocalEmbeddingProvider({
    modelId: "stub", dimensions: 2, modelsDir: tempWorkspace(t), idleTimeoutMs: 3000,
    loadRuntime: async () => {
      if (++attempts === 1) throw new Error("temporary");
      return { env: {}, pipeline: async () => async () => ({ data: [1, 0] }) };
    },
  });
  await assert.rejects(provider.warmupBlocking(), /temporary/);
  await provider.tryEmbedNonBlocking("early");
  assert.equal(attempts, 1);
  await delay(1050);
  await provider.tryEmbedNonBlocking("retry");
  await delay(10);
  assert.equal(attempts, 2);
  assert.equal(provider.isReady(), true);
  await provider.dispose();
});

test("stdin EOF triggers one clean shutdown after a database write", { timeout: 8000 }, async (t) => {
  const { spawn } = await import("node:child_process");
  const { once } = await import("node:events");
  const { createInterface } = await import("node:readline");
  const root = tempWorkspace(t);
  const child = spawn(process.execPath, [path.resolve("dist/index.js")], {
    cwd: root, windowsHide: true,
    env: { ...process.env, REX_MEMORY_DIR: root, REX_LOG_LEVEL: "info", REX_EMBEDDING_MODE: "bm25-only" },
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const closed = once(child, "close");
  let stderr = "";
  child.stderr.on("data", (data) => { stderr += data; });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = (message) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  send({ id: 1, method: "initialize", params: {
    protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "eof", version: "1" },
  } });
  assert.equal(JSON.parse((await lines.next()).value).result.serverInfo.version, "0.1.1");
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/call", params: { name: "memory_store", arguments: { entries: [fact("EOF sentinel")] } } });
  const stored = parseToolJson(JSON.parse((await lines.next()).value).result);
  child.stdin.end();
  assert.deepEqual(await closed, [0, null]);
  assert.equal(stderr.match(/shutting down Rex Memory/g)?.length, 1);
  assert.match(stderr, /stdin (end|close)/);
  const db = new DatabaseSync(path.join(root, "repos", stored.repoId, "memory.db"), { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT content FROM memories").get().content, "EOF sentinel");
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  } finally {
    db.close();
  }
});

test("SQLite initialization closes its handle on extension lockdown or core DDL failure", async (t) => {
  const { SqliteStorageAdapter } = await import("../src/storage/sqlite/sqlite-adapter.ts");
  const root = tempWorkspace(t);
  const options = {
    repoId: "init", canonicalRoot: root, dbPath: path.join(root, "memory.db"),
    embeddingDims: 384, busyTimeoutMs: 5000, cacheSizeKib: 2000,
  };
  const raw = new DatabaseSync(options.dbPath);
  raw.exec("CREATE TABLE memories (id TEXT)");
  raw.close();
  const close = t.mock.method(DatabaseSync.prototype, "close");
  const lock = t.mock.method(DatabaseSync.prototype, "enableLoadExtension", () => {
    throw new Error("lockdown failed");
  });
  assert.throws(() => new SqliteStorageAdapter(options), /lockdown failed/);
  assert.equal(close.mock.callCount(), 1);
  lock.mock.restore();
  assert.throws(() => new SqliteStorageAdapter(options), /no such column/);
  assert.equal(close.mock.callCount(), 2);
});

test("Stdio guard routes console.dir output exclusively to stderr", () => {
  const script = [
    'import { installStdioGuard } from "./src/core/logger.ts";',
    'installStdioGuard(); console.dir({ marker: "dir-sentinel" });',
  ].join("\n");
  const result = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], {
    encoding: "utf8", windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /dir-sentinel/);
});
