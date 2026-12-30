import assert from "node:assert/strict";
import fs from "node:fs";
import * as nodeModule from "node:module";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
// Shared helpers for the *.test.mjs files. Not a test file: the glob in npm test skips it.
export function parseToolJson(toolResult) {
  assert.notEqual(toolResult.isError, true, `MCP tool returned error: ${JSON.stringify(toolResult)}`);
  const textBlock = toolResult.content.find((c) => c.type === "text");
  assert.ok(textBlock, "Expected text block in MCP tool response");
  return JSON.parse(textBlock.text);
}

// Exercise the real stdio server against a private database per test.
export async function fixture(t) {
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

export const fact = (content, extra = {}) => ({ content, tier: "semantic", ...extra });
// Load individual source modules for a controlled in-flight embedding and the
// production estimator. The CLI bundle intentionally exposes no test hooks.
export function registerSourceModules() {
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
// Batch 2 lifecycle and recovery tests.
export function tempWorkspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rex-lifecycle-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
