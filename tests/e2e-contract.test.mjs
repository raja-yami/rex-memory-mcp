import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { parseToolJson } from "./helpers.mjs";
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
  const statusAfterStore = parseToolJson(await client.callTool({
    name: "memory_status",
    arguments: { project_path: repoADir },
  }));
  assert.equal(statusAfterStore.sqliteVecEnabled, true);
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

