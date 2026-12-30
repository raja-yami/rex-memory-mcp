// Regenerates tests/fixtures/v0.1.1-memory-*.sql from the released v0.1.1 code.
//
// Usage (from the repository root, needs git, tar, and an installed node_modules):
//   node tests/fixtures/make-v0.1.1-fixtures.mjs
//
// The script builds the `v0.1.1` tag in a temporary directory, stores synthetic memories
// through the real MCP server, and writes a SQL dump of each resulting database. Tests rebuild the
// database from the dump (see loadLegacyFixture in tests/helpers.mjs), which keeps the repository
// free of binary files (an empty vec0 table alone preallocates about 1.5 MB). No real user data is used.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import * as sqliteVec from "sqlite-vec";

const repoRoot = path.resolve(import.meta.dirname, "..", "..");
const outDir = path.resolve(import.meta.dirname);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rex-fixture-"));

function sqlLiteral(value) {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (value instanceof Uint8Array) return `X'${Buffer.from(value).toString("hex")}'`;
  return `'${String(value).replaceAll("'", "''")}'`;
}

// Dumps tables, rows and indexes. Virtual-table shadow tables are skipped because the virtual
// tables recreate them; rows are re-inserted through the virtual tables themselves.
function dumpDatabase(dbPath) {
  const db = new DatabaseSync(dbPath, { allowExtension: true, readOnly: true });
  sqliteVec.load(db);
  db.enableLoadExtension(false);
  const userVersion = Number(db.prepare("PRAGMA user_version").get().user_version);
  const objects = db.prepare(
    "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid"
  ).all().filter((o) => !/^memories_(fts|vec)_/.test(o.name));
  const lines = [`PRAGMA user_version = ${userVersion};`];
  for (const o of objects.filter((x) => x.type === "table")) lines.push(`${o.sql};`);
  for (const o of objects.filter((x) => x.type === "table")) {
    const columns = db.prepare(`PRAGMA table_info(${o.name})`).all().map((c) => c.name);
    for (const row of db.prepare(`SELECT ${columns.join(", ")} FROM ${o.name}`).all()) {
      lines.push(`INSERT INTO ${o.name} (${columns.join(", ")}) VALUES (${columns.map((c) => sqlLiteral(row[c])).join(", ")});`);
    }
  }
  for (const o of objects.filter((x) => x.type === "index")) lines.push(`${o.sql};`);
  db.close();
  return lines.join("\n") + "\n";
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", shell: process.platform === "win32", ...options });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed (${result.status})`);
}

try {
  const src = path.join(tmp, "v0.1.1");
  fs.mkdirSync(src);
  run("git", ["archive", "--format=tar", "-o", path.join(tmp, "v0.1.1.tar"), "v0.1.1"], { cwd: repoRoot });
  run("tar", ["-xf", path.join(tmp, "v0.1.1.tar"), "-C", src]);
  fs.symlinkSync(path.join(repoRoot, "node_modules"), path.join(src, "node_modules"), "junction");
  run("npx", ["tsup"], { cwd: src });

  const projectDir = path.join(tmp, "fixture-project");
  fs.mkdirSync(projectDir);

  for (const dims of [384, 768]) {
    const dataDir = path.join(tmp, `data-${dims}`);
    const client = new Client({ name: "fixture-maker", version: "1" });
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [path.join(src, "dist", "index.js")],
      env: {
        ...process.env,
        REX_MEMORY_DIR: dataDir,
        REX_EMBEDDING_MODE: "bm25-only",
        REX_EMBEDDING_DIMS: String(dims),
      },
      stderr: "pipe",
    }));
    const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
    const base = { project_path: projectDir };
    await call("memory_store", {
      ...base,
      entries: [
        { content: "Use Postgres database driver for primary persistence.", tier: "semantic", topic_key: "db.driver", file_paths: ["src/db/client.ts"], source_authority: "verified_code" },
        { content: "Never write debug logs to stdout in MCP stdio servers.", tier: "procedural", topic_key: "mcp.stdio_logging", source_authority: "user_explicit" },
        { content: "Hit SQLITE_BUSY during parallel writes in the adapter.", tier: "episodic", topic_key: "bug.sqlite_busy", symbols: ["SqliteStorageAdapter"] },
      ],
    });
    // Supersedes the Postgres entry, which leaves history, edges and audit rows.
    await call("memory_store", {
      ...base,
      entries: [
        { content: "Replaced Postgres with built-in node:sqlite for local storage.", tier: "semantic", topic_key: "db.driver", file_paths: ["src/db/client.ts"], source_authority: "verified_code" },
      ],
    });
    const status = await call("memory_status", base);
    await client.close();

    // v0.1.1 only stores vectors when ONNX is ready. Add deterministic ones to two active rows
    // so the fixture also covers `memories_vec` content.
    const db = new DatabaseSync(status.dbPath, { allowExtension: true });
    sqliteVec.load(db);
    db.enableLoadExtension(false);
    const active = db.prepare("SELECT id FROM memories WHERE status = 'active' ORDER BY id LIMIT 2").all();
    active.forEach((row, index) => {
      const vec = new Float32Array(dims);
      vec[index] = 1;
      const bytes = new Uint8Array(vec.buffer);
      db.prepare("UPDATE memories SET embedding_status = 'ready', embedding_blob = ? WHERE id = ?").run(bytes, row.id);
      db.prepare("INSERT INTO memories_vec (memory_id, embedding) VALUES (?, ?)").run(row.id, bytes);
    });
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();

    const target = path.join(outDir, `v0.1.1-memory-${dims}.sql`);
    // The repo_id depends on the project path, so tests substitute their own value.
    fs.writeFileSync(target, dumpDatabase(status.dbPath).replaceAll(status.repoId, "{{REPO_ID}}"));
    process.stdout.write(`wrote ${target} (${fs.statSync(target).size} bytes)\n`);
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
