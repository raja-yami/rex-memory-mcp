import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fact, parseToolJson, tempWorkspace } from "./helpers.mjs";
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
  // The server reports the package version, so a release bump cannot leave SERVER_VERSION behind.
  const packageVersion = JSON.parse(fs.readFileSync("package.json", "utf8")).version;
  assert.equal(JSON.parse((await lines.next()).value).result.serverInfo.version, packageVersion);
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
