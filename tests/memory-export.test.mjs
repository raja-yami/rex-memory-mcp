import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { legacyProject, registerSourceModules, session, snapshotAll, tempRoot } from "./helpers.mjs";

registerSourceModules();

const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

const directoryState = (dir) =>
  Object.fromEntries(
    fs.readdirSync(dir).sort().map((name) => {
      const full = path.join(dir, name);
      const st = fs.lstatSync(full);
      if (st.isDirectory()) return [name, directoryState(full)];
      if (name.endsWith("-shm")) return [name, st.size];
      return [name, sha256(full)];
    })
  );

function makeProject(t) {
  const root = tempRoot(t, "rex-export-");
  const project = path.join(root, "proj");
  fs.mkdirSync(project, { recursive: true });
  return { root, project, dataDir: path.join(root, "data") };
}

function runCli(args, env = {}) {
  return spawnSync(process.execPath, [path.resolve("dist/index.js"), ...args], {
    env: { ...process.env, REX_EMBEDDING_MODE: "bm25-only", ...env },
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
  });
}

test("--export jsonl outputs complete self-contained memories, entity links, supersede/conflict edges, audit history, and metadata deterministically without mutating storage", async (t) => {
  const { project, dataDir } = makeProject(t);
  let dbPath = "";
  let oldId = "";
  let newId = "";

  await session({ REX_MEMORY_DIR: dataDir }, async ({ call }) => {
    const first = await call("memory_store", {
      project_path: project,
      session_id: "sess-exp-1",
      entries: [
        {
          content: "Initial storage plan using external Redis cache before local SQLite adoption.",
          tier: "semantic",
          topic_key: "storage.engine",
          file_paths: ["src/storage/redis.ts"],
          symbols: ["RedisCacheStore"],
          tags: ["storage", "legacy"],
          source_authority: "verified_code",
        },
        {
          content: "Never emit debug output to stdout on MCP stdio servers.",
          tier: "procedural",
          topic_key: "mcp.stdio_guard",
          file_paths: ["src/core/logger.ts"],
          symbols: ["installStdioGuard"],
          tags: ["mcp", "stdio"],
          source_authority: "user_explicit",
        },
        {
          content: "Fixed ECONNRESET retry loop by capping jitter backoff at 250ms.",
          tier: "episodic",
          file_paths: ["src/net/retry.ts"],
          symbols: ["ECONNRESET"],
          source_authority: "verified_code",
        },
        {
          content: "Active session task implementing Phase 3A export pipeline.",
          tier: "working",
          file_paths: ["src/core/memory-export.ts"],
        },
      ],
    });
    oldId = first.stored[0].id;

    const second = await call("memory_store", {
      project_path: project,
      entries: [
        {
          content: "Adopted embedded node:sqlite with WAL mode for per-repository isolated storage.",
          tier: "semantic",
          topic_key: "storage.engine",
          file_paths: ["src/storage/sqlite/sqlite-adapter.ts"],
          symbols: ["SqliteStorageAdapter"],
          tags: ["storage", "sqlite"],
          source_authority: "user_explicit",
        },
        {
          content: "Unverified suggestion to disable WAL synchronous pragma everywhere.",
          tier: "semantic",
          topic_key: "storage.engine",
          source_authority: "agent_inferred",
        },
      ],
    });
    newId = second.stored[0].id;
    dbPath = (await call("memory_status", { project_path: project })).dbPath;
  });

  const dbDir = path.dirname(dbPath);
  const dbHashBefore = sha256(dbPath);
  const dirBefore = directoryState(dbDir);

  const run1 = runCli(["--export", "--project", project, "--format", "jsonl"], {
    REX_MEMORY_DIR: dataDir,
  });
  assert.equal(run1.status, 0, `CLI --export failed: ${run1.stderr}`);

  const lines = run1.stdout
    .trim()
    .split("\n")
    .filter((l) => l.length > 0)
    .map((line) => JSON.parse(line));

  assert.equal(lines[0].type, "header");
  assert.equal(lines[0].format, "rex-memory-jsonl");
  assert.equal(lines[0].exportVersion, 1);
  assert.equal(lines[0].schemaVersion, 4);
  assert.equal(lines[0].meta.embedding_dims, "384");

  const memories = lines.filter((r) => r.type === "memory");
  const entities = lines.filter((r) => r.type === "entity");
  const memoryEntities = lines.filter((r) => r.type === "memory_entity");
  const edges = lines.filter((r) => r.type === "edge");
  const audits = lines.filter((r) => r.type === "audit");

  assert.equal(memories.length, 6);
  assert.equal(lines[0].counts.memories, 6);
  assert.ok(entities.length >= 6);
  assert.ok(memoryEntities.length >= 6);
  assert.ok(audits.length >= 6);

  const oldMem = memories.find((m) => m.id === oldId);
  const newMem = memories.find((m) => m.id === newId);
  assert.equal(oldMem.status, "superseded");
  assert.equal(oldMem.supersededBy, newId);
  assert.equal(newMem.status, "active");

  assert.equal(
    edges.some((e) => e.sourceId === newId && e.targetId === oldId && e.edgeType === "SUPERSEDES"),
    true
  );
  assert.equal(
    edges.some((e) => e.targetId === newId && e.edgeType === "CONFLICTS_WITH"),
    true
  );

  // Writing to --out file produces identical data rows and keeps DB completely untouched.
  const outFile = path.join(tempRoot(t, "rex-export-out-"), "backup.jsonl");
  const run2 = runCli(["--export", "--project", project, "--out", outFile], {
    REX_MEMORY_DIR: dataDir,
  });
  assert.equal(run2.status, 0, run2.stderr);
  assert.equal(fs.existsSync(outFile), true);
  const fileLines = fs.readFileSync(outFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(
    fileLines.filter((r) => r.type !== "header"),
    lines.filter((r) => r.type !== "header")
  );

  assert.equal(sha256(dbPath), dbHashBefore);
  assert.deepEqual(directoryState(dbDir), dirBefore);
});

test("--export --format markdown produces a single compact Markdown document with YAML front matter and explicit privacy warning", async (t) => {
  const { project, dataDir } = makeProject(t);

  await session({ REX_MEMORY_DIR: dataDir }, async ({ call }) => {
    await call("memory_store", {
      project_path: project,
      entries: [
        {
          content: "Enforce REX_ALLOWED_ROOTS containment before reading .git configuration.",
          tier: "procedural",
          topic_key: "security.allowed_roots",
          file_paths: ["src/core/repo-resolver.ts"],
          symbols: ["RepoResolver"],
          source_authority: "user_explicit",
        },
        {
          content: "Outdated path check before symlink ancestor resolution.",
          tier: "semantic",
          topic_key: "security.path_check",
          source_authority: "agent_inferred",
        },
        {
          content: "Resolve deepest existing ancestor via realpathSync.native to block symlink escapes.",
          tier: "semantic",
          topic_key: "security.path_check",
          file_paths: ["src/core/repo-resolver.ts"],
          source_authority: "verified_code",
        },
      ],
    });
  });

  const mdRun = runCli(["--export", "--project", project, "--format", "markdown"], {
    REX_MEMORY_DIR: dataDir,
  });
  assert.equal(mdRun.status, 0, mdRun.stderr);

  const md = mdRun.stdout;
  assert.match(md, /^---\n[\s\S]*?format:\s*rex-memory-markdown[\s\S]*?privacy_notice:/);
  assert.match(md, /\[!WARNING\]|Privacy Warning/i);
  assert.match(md, /secrets|credentials|personal data/i);
  assert.match(md, /Enforce REX_ALLOWED_ROOTS containment/);
  assert.match(md, /Resolve deepest existing ancestor/);
  assert.match(md, /Superseded|Historical/i);
});

test("--export is strictly read-only on legacy v0.1.1 DBs, refuses uninitialized repos without creating files, and enforces REX_ALLOWED_ROOTS", async (t) => {
  // 1. Uninitialized repo
  const uninit = makeProject(t);
  const uninitRun = runCli(["--export", "--project", uninit.project], {
    REX_MEMORY_DIR: uninit.dataDir,
  });
  assert.equal(uninitRun.status, 1);
  assert.match(uninitRun.stderr, /No Rex database|not initialized/i);
  assert.deepEqual(fs.readdirSync(uninit.root).sort(), ["proj"]);

  // 2. Legacy v0.1.1 schema v2 DB: exports without migrating or creating side files
  const snapshotCopy = (srcDb) => {
    const tmpDir = tempRoot(t, "rex-snap-copy-");
    const copyPath = path.join(tmpDir, "memory.db");
    fs.copyFileSync(srcDb, copyPath);
    return snapshotAll(copyPath);
  };
  const legacy = await legacyProject(t, "v0.1.1-memory-384.sql");
  const legacyDir = path.dirname(legacy.dbPath);
  const beforeDir = directoryState(legacyDir);
  const beforeSnap = snapshotCopy(legacy.dbPath);

  const legacyRun = runCli(["--export", "--project", legacy.project, "--format", "jsonl"], {
    REX_MEMORY_DIR: legacy.dataDir,
  });
  assert.equal(legacyRun.status, 0, legacyRun.stderr);
  const parsed = legacyRun.stdout.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(parsed[0].schemaVersion, 2);
  assert.ok(parsed.filter((r) => r.type === "memory").length >= 4);
  assert.deepEqual(directoryState(legacyDir), beforeDir);
  assert.deepEqual(snapshotCopy(legacy.dbPath), beforeSnap);

  // 3. REX_ALLOWED_ROOTS enforcement
  const allowedDir = path.join(uninit.root, "allowed-only");
  fs.mkdirSync(allowedDir, { recursive: true });
  const deniedRun = runCli(["--export", "--project", legacy.project], {
    REX_MEMORY_DIR: legacy.dataDir,
    REX_ALLOWED_ROOTS: allowedDir,
  });
  assert.equal(deniedRun.status, 1);
  assert.match(deniedRun.stderr, /PROJECT_PATH_NOT_ALLOWED/);
});
