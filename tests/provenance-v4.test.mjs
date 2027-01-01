import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  legacyProject,
  openDatabase,
  readOnly,
  registerSourceModules,
  session,
  snapshotAll,
  tempRoot,
} from "./helpers.mjs";

registerSourceModules();

const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

function runCli(args, env = {}) {
  return spawnSync(process.execPath, [path.resolve("dist/index.js"), ...args], {
    env: { ...process.env, REX_EMBEDDING_MODE: "bm25-only", ...env },
    encoding: "utf8",
  });
}

function snapshotCopy(t, srcDbPath) {
  const copyDir = tempRoot(t, "rex-v4-snap-");
  const copyPath = path.join(copyDir, "memory.db");
  fs.copyFileSync(srcDbPath, copyPath);
  return snapshotAll(copyPath);
}

test("extractCodeEntities tags provenance, suppresses ecosystem/prose noise, rejects domains, and handles case collisions", async () => {
  const { extractCodeEntities } = await import("../src/core/code-extractor.ts");
  const res = extractCodeEntities(
    [
      "Use `SqliteStorageAdapter` and `src/db/schema.ts` with ERR_SQLITE_BUSY and buildSafeFts5Query.",
      "Noise: LangChain, DevOps, WebSocket, OpenAI, CircleCI, GraphQL, HuggingFace, FastAPI, RabbitMQ, CloudFlare.",
      "Prose: readOnly dryRun filePaths fileName.",
      "Domains: api.openai.com/v1/chat.json docs.example.org/guide.md.",
      "Case collisions: src/config.ts and configLoader plus `ConfigLoader`.",
    ].join(" "),
    ["src/Config.ts"],
    ["OpenAI", "ConfigLoader"]
  );

  assert.ok(res.provenance, "extractCodeEntities must return provenance map");
  // Explicit wins and is never filtered
  assert.equal(res.provenance.files["src/config.ts"], "explicit");
  assert.equal(res.provenance.symbols["openai"], "explicit");
  assert.equal(res.provenance.symbols["configloader"], "explicit");
  // Extracted vs heuristic
  assert.equal(res.provenance.files["src/db/schema.ts"], "extracted");
  assert.equal(res.provenance.symbols["sqlitestorageadapter"], "extracted");
  assert.equal(res.provenance.symbols["err_sqlite_busy"], "extracted");
  assert.equal(res.provenance.errorCodes["err_sqlite_busy"], "extracted");
  assert.equal(res.provenance.symbols["buildsafefts5query"], "heuristic");
  // Noise blocked
  for (const noise of [
    "LangChain",
    "DevOps",
    "WebSocket",
    "CircleCI",
    "GraphQL",
    "HuggingFace",
    "FastAPI",
    "RabbitMQ",
    "CloudFlare",
    "readOnly",
    "dryRun",
    "filePaths",
    "fileName",
  ]) {
    assert.equal(
      res.symbols.includes(noise),
      false,
      `noise symbol '${noise}' must be filtered out`
    );
  }
  // Domains rejected
  assert.equal(res.filePaths.some((f) => f.includes("openai.com") || f.includes("example.org")), false);
  // Intra-memory case-collision dedup
  assert.deepEqual(
    res.filePaths.filter((f) => f.toLowerCase() === "src/config.ts"),
    ["src/Config.ts"]
  );
  assert.deepEqual(
    res.symbols.filter((s) => s.toLowerCase() === "configloader"),
    ["ConfigLoader"]
  );
});

test("Backticked ecosystem names stay extracted code references while prose mentions stay filtered", async () => {
  const { extractCodeEntities } = await import("../src/core/code-extractor.ts");

  const backticked = extractCodeEntities("Resolver wraps the `GraphQL` schema loader and `SQLite` adapter.");
  assert.equal(backticked.symbols.includes("GraphQL"), true);
  assert.equal(backticked.symbols.includes("SQLite"), true);
  assert.equal(backticked.provenance.symbols["graphql"], "extracted");
  assert.equal(backticked.provenance.symbols["sqlite"], "extracted");

  const prose = extractCodeEntities("Resolver wraps the GraphQL schema loader and SQLite adapter.");
  assert.equal(prose.symbols.includes("GraphQL"), false);
  assert.equal(prose.symbols.includes("SQLite"), false);
  assert.equal(Object.hasOwn(prose.provenance.symbols, "graphql"), false);

  // File names inside backticks still belong to file paths, not symbols.
  const fileTick = extractCodeEntities("See `config.json` for defaults.");
  assert.equal(fileTick.symbols.includes("config.json"), false);
});

test("Schema v3 -> v4 migration backs up v0.2.0 DB before DDL, defaults links to unknown, is idempotent, and aborts fail-safe", async (t) => {
  // 1. Fail-safe abort when backup fails
  const blocked = await legacyProject(t, "v0.2.0-memory-384.sql");
  const blockedHashBefore = sha256(blocked.dbPath);
  const blockedSnapBefore = snapshotCopy(t, blocked.dbPath);
  assert.equal(blockedSnapBefore.userVersion, 3);
  fs.writeFileSync(path.join(path.dirname(blocked.dbPath), "backups"), "blocker", "utf8");

  const { result: failedCall } = await session({ REX_MEMORY_DIR: blocked.dataDir }, ({ client }) =>
    client.callTool({ name: "memory_prune", arguments: { project_path: blocked.project } })
  );
  assert.equal(failedCall.isError, true);
  assert.match(failedCall.content[0].text, /PRE_MIGRATION_BACKUP_FAILED/);
  assert.equal(sha256(blocked.dbPath), blockedHashBefore);
  assert.deepEqual(snapshotCopy(t, blocked.dbPath), blockedSnapBefore);

  // 2. Clean v3 -> v4 migration
  const { project, dataDir, dbPath } = await legacyProject(t, "v0.2.0-memory-384.sql");
  const backupsDir = path.join(path.dirname(dbPath), "backups");
  const beforeSnap = snapshotCopy(t, dbPath);
  assert.equal(beforeSnap.userVersion, 3);

  const { result: roStatus } = await session({ REX_MEMORY_DIR: dataDir }, ({ call }) =>
    call("memory_status", { project_path: project })
  );
  assert.equal(roStatus.schemaVersion, 3);
  assert.equal(roStatus.migrationPending, true);
  assert.equal(fs.existsSync(backupsDir), false);

  await session({ REX_MEMORY_DIR: dataDir }, ({ call }) => openDatabase(call, project));
  const backupFiles = fs.readdirSync(backupsDir).sort();
  assert.equal(backupFiles.length, 1);
  assert.match(backupFiles[0], /^memory\.v3-to-v4\.\d{8}T\d{9}Z(?:-[a-z0-9]+)?\.bak\.db$/);
  const backupSnap = snapshotCopy(t, path.join(backupsDir, backupFiles[0]));
  assert.equal(backupSnap.userVersion, 3);
  assert.deepEqual(backupSnap, beforeSnap);

  const afterSnap = snapshotCopy(t, dbPath);
  assert.equal(afterSnap.userVersion, 4);
  assert.ok(afterSnap.tables.memory_entities.length > 0);
  assert.equal(
    afterSnap.tables.memory_entities.every((r) => r.provenance === "unknown"),
    true
  );

  // Reopen is idempotent
  await session({ REX_MEMORY_DIR: dataDir }, ({ call }) => openDatabase(call, project));
  assert.deepEqual(fs.readdirSync(backupsDir).sort(), backupFiles);
});

test("Schema v4 persists explicit/extracted/heuristic provenance, surfaces counts in --report, and round-trips via JSONL export/import", async (t) => {
  const root = tempRoot(t, "rex-v4-rt-");
  const projectA = path.join(root, "repo-a");
  const projectB = path.join(root, "repo-b");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(projectA, { recursive: true });
  fs.mkdirSync(projectB, { recursive: true });

  const { result: statusA } = await session({ REX_MEMORY_DIR: dataDir }, async ({ call }) => {
    await call("memory_store", {
      project_path: projectA,
      entries: [
        {
          content: "Uses `StdioServerTransport`, ERR_MCP_TRANSPORT, and installStdioGuard at startup.",
          tier: "semantic",
          topic_key: "mcp.server",
          file_paths: ["src/server.ts"],
          symbols: ["createRexMcpServer"],
          source_authority: "verified_code",
        },
      ],
    });
    return call("memory_status", { project_path: projectA });
  });

  const db = readOnly(statusA.dbPath);
  const provRows = db
    .prepare(
      `SELECT e.entity_type, e.normalized_name, me.provenance
       FROM memory_entities me
       JOIN entities e ON e.id = me.entity_id
       ORDER BY e.entity_type, e.normalized_name`
    )
    .all();
  db.close();

  const byKey = new Map(provRows.map((r) => [`${r.entity_type}:${r.normalized_name}`, r.provenance]));
  assert.equal(byKey.get("file:src/server.ts"), "explicit");
  assert.equal(byKey.get("symbol:createrexmcpserver"), "explicit");
  assert.equal(byKey.get("topic:mcp.server"), "explicit");
  assert.equal(byKey.get("symbol:stdioservertransport"), "extracted");
  assert.equal(byKey.get("symbol:err_mcp_transport"), "extracted");
  assert.equal(byKey.get("error_code:err_mcp_transport"), "extracted");
  assert.equal(byKey.get("symbol:installstdioguard"), "heuristic");

  const reportA = runCli(["--report", "--project", projectA, "--format", "json"], { REX_MEMORY_DIR: dataDir });
  assert.equal(reportA.status, 0, reportA.stderr);
  const parsedA = JSON.parse(reportA.stdout);
  assert.deepEqual(parsedA.provenanceCounts, {
    explicit: 3,
    extracted: 3,
    heuristic: 1,
    unknown: 0,
  });

  // Export and import into repo-b
  const exportFile = path.join(root, "export.jsonl");
  const expRes = runCli(["--export", "--project", projectA, "--format", "jsonl", "--out", exportFile], {
    REX_MEMORY_DIR: dataDir,
  });
  assert.equal(expRes.status, 0, expRes.stderr);

  const impRes = runCli(
    ["--import", exportFile, "--project", projectB, "--allow-repo-remap"],
    { REX_MEMORY_DIR: dataDir }
  );
  assert.equal(impRes.status, 0, impRes.stderr);

  const reportB = runCli(["--report", "--project", projectB, "--format", "json"], { REX_MEMORY_DIR: dataDir });
  assert.equal(reportB.status, 0, reportB.stderr);
  assert.deepEqual(JSON.parse(reportB.stdout).provenanceCounts, parsedA.provenanceCounts);

  // Verify legacy JSONL memory_entity line without provenance defaults to 'unknown'
  const { parseAndValidateImportJsonl } = await import("../src/core/memory-import.ts");
  const legacyLine = JSON.stringify({
    type: "memory_entity",
    memoryId: "mem_legacy",
    entityId: "ent_1",
    entityType: "symbol",
    normalizedName: "legacySym",
    relationType: "MENTIONS_SYMBOL",
  });
  const parsedLegacy = parseAndValidateImportJsonl(legacyLine);
  assert.equal(parsedLegacy.errors.length, 0);
  assert.equal(parsedLegacy.memoryEntities[0].provenance, "unknown");
});

test("Case-collision files preserve original casing in memories while remaining retrievable", async (t) => {
  const root = tempRoot(t, "rex-case-col-");
  const project = path.join(root, "repo");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(path.join(project, "docs"), { recursive: true });
  fs.mkdirSync(path.join(project, "src"), { recursive: true });
  fs.writeFileSync(path.join(project, "docs", "README.md"), "# Docs\n", "utf8");
  fs.writeFileSync(path.join(project, "src", "Config.ts"), "export const C = 1;\n", "utf8");

  await session({ REX_MEMORY_DIR: dataDir }, async ({ call }) => {
    await call("memory_store", {
      project_path: project,
      entries: [
        {
          content: "Upper-case DocsReadmeIndex documents API overview.",
          tier: "semantic",
          file_paths: ["docs/README.md"],
        },
        {
          content: "Mixed-case LegacyReadmeStub marks deprecated guide.",
          tier: "semantic",
          file_paths: ["docs/Readme.md"],
        },
      ],
    });
    const status = await call("memory_status", { project_path: project, check_links: true });
    assert.ok(status.linkHealth.checked >= 1);
    const ret = await call("memory_retrieve", {
      project_path: project,
      query: "DocsReadmeIndex",
      active_files: ["docs/README.md"],
    });
    assert.match(ret.items[0].content, /DocsReadmeIndex/);
  });

  // Suppress unused import note if DatabaseSync not needed directly
  assert.equal(typeof DatabaseSync, "function");
});

test("one memory retains both explicit spellings but only one normalized file entity", async (t) => {
  const { fixture, fact } = await import("./helpers.mjs");
  const { store, db, run } = await fixture(t);
  await store(fact("See docs/readme.md for usage.", {
    file_paths: ["docs/README.md", "docs/Readme.md", "docs/README.md"],
  }));
  const row = db.prepare("SELECT file_paths_json FROM memories").get();
  assert.deepEqual(JSON.parse(row.file_paths_json), ["docs/README.md", "docs/Readme.md"]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM entities WHERE normalized_name = 'docs/readme.md'").get().n, 1);
  const status = await run("memory_status", { check_links: true });
  assert.equal(status.linkHealth.checked, 2);
});
