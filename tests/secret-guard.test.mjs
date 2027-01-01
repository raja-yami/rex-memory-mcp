import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fact, session, tempRoot } from "./helpers.mjs";

const fake = "A".repeat(36);
const token = "ghp_" + fake;
const patterns = [
  "-----BEGIN RSA PRIVATE KEY-----", "-----BEGIN PRIVATE KEY-----",
  "AKIA" + fake.slice(0, 16), "AIza" + fake.slice(0, 35),
  ...["ghp_", "gho_", "ghu_", "ghs_", "github_pat_", "sk-", "sk-ant-", "sk_live_", "rk_live_",
    "xoxb-", "xoxa-", "xoxp-", "xoxr-", "xoxs-", "Authorization: Bearer "].map(prefix => prefix + fake),
  ...["postgres", "postgresql", "mysql", "mongodb", "mongodb+srv", "redis", "amqp"]
    .map(protocol => protocol + "://user:sample@localhost/db"),
];

function guarded(t) {
  const root = tempRoot(t);
  return { REX_MEMORY_DIR: path.join(root, "data"), REX_BLOCK_SECRETS: "1" };
}

async function rejected(client, name, args, field, secret) {
  const response = await client.callTool({ name, arguments: args });
  assert.equal(response.isError, true);
  assert.equal(JSON.stringify(response).includes(secret), false);
  const error = JSON.parse(response.content[0].text);
  assert.equal(error.code, "SECRET_DETECTED");
  assert.ok(error.error.includes(field));
  if (secret === token) assert.ok(error.error.includes("GitHub credential in " + field + "."));
}

test("guard rejects each credential family before opening storage and redacts stderr", async (t) => {
  const env = guarded(t);
  const { stderr } = await session(env, async ({ client, call }) => {
    for (const secret of patterns) {
      await rejected(client, "memory_store", { entries: [fact("Use " + secret)] }, "entries[0].content", secret);
    }
    assert.equal((await call("memory_status", {})).status, "not_initialized");
  });
  for (const secret of patterns) assert.equal(stderr().includes(secret), false);
});

test("true guards every store field atomically and rejects merge before source lookup", async (t) => {
  const env = { ...guarded(t), REX_BLOCK_SECRETS: "true" };
  const { stderr } = await session(env, async ({ client, call }) => {
    for (const field of ["topic", "topic_key", "reasoning", "tags", "content", "symbols", "file_paths"]) {
      const value = ["tags", "symbols", "file_paths"].includes(field) ? [token] : token;
      await rejected(client, "memory_store", {
        entries: [fact("First valid fact"), fact("Second fact", { [field]: value })],
      }, `entries[1].${field}`, token);
    }
    await rejected(client, "memory_resolve_conflict", {
      resolution: "merge", losing_ids: ["mem_absent"], merged_content: token,
    }, "merged_content", token);
    await rejected(client, "memory_resolve_conflict", {
      resolution: "merge", losing_ids: ["mem_absent"], merged_content: "Clean merge", merged_topic_key: token,
    }, "merged_topic_key", token);
    assert.equal((await call("memory_status", {})).status, "not_initialized");
  });
  assert.equal(stderr().includes(token), false);
});

test("store advertises the same optional fields and discards them in both modes", async (t) => {
  const schemas = [];
  for (const flag of ["0", "1"]) {
    const env = { ...guarded(t), REX_BLOCK_SECRETS: flag };
    const { result: dbPath } = await session(env, async ({ client, call }) => {
      const { tools } = await client.listTools();
      const schema = tools.find(tool => tool.name === "memory_store").inputSchema;
      schemas.push(schema);
      const item = schema.properties.entries.items;
      for (const field of ["topic", "reasoning"]) {
        assert.equal(item.properties[field]?.type, "string");
        assert.equal(item.required.includes(field), false);
      }
      const result = await call("memory_store", {
        entries: [fact("Persist only this fact", { topic: "TransientTopicMarker", reasoning: "TransientReasonMarker" })],
      });
      assert.equal(result.stored.length, 1);
      return (await call("memory_status", {})).dbPath;
    });
    const bytes = fs.readFileSync(dbPath);
    assert.ok(bytes.includes("Persist only this fact"));
    assert.equal(bytes.includes("TransientTopicMarker"), false);
    assert.equal(bytes.includes("TransientReasonMarker"), false);
  }
  assert.deepEqual(schemas[0], schemas[1]);
});

test("ordinary code passes and credential blocking defaults to off", async (t) => {
  for (const flag of ["1", "", "0"]) {
    const content = flag === "1"
      ? "Use process.env.API_KEY and Authorization: Bearer $TOKEN with postgres://localhost/db, sk-test and task-abcdefghijklmnopqrstuvwxyz."
      : token;
    const { result } = await session({ ...guarded(t), REX_BLOCK_SECRETS: flag }, ({ call }) =>
      call("memory_store", { entries: [fact(content)] }));
    assert.equal(result.stored.length, 1);
  }
});

test("CLI rejects a late secret before replace, backup or logging", async (t) => {
  const env = guarded(t);
  const project = path.dirname(env.REX_MEMORY_DIR);
  const { result: dbPath } = await session(env, async ({ call }) => {
    await call("memory_store", { project_path: project, entries: [fact("Clean first row"), fact("Another clean row")] });
    return (await call("memory_status", { project_path: project })).dbPath;
  });
  const file = path.join(project, "input.jsonl");
  const cli = (...args) => spawnSync(process.execPath, ["dist/index.js", ...args, "--project", project], {
    encoding: "utf8", env: { ...process.env, ...env, REX_EMBEDDING_MODE: "bm25-only" }, windowsHide: true,
  });
  assert.equal(cli("--export", "--out", file).status, 0);
  const rows = fs.readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const index = rows.findLastIndex(row => row.type === "memory");
  rows[index].tags = [token];
  const lines = rows.map(row => JSON.stringify(row));
  lines.splice(index, 0, ""); // A blank physical line still counts.
  fs.writeFileSync(file, lines.join("\r\n"));
  const before = fs.readFileSync(dbPath);
  const files = fs.readdirSync(path.dirname(dbPath));
  const result = cli("--import", file, "--mode", "replace", "--confirm");
  assert.equal(result.status, 1);
  assert.equal((result.stdout + result.stderr).includes(token), false);
  assert.match(result.stderr, /SECRET_DETECTED.*github.*tags/i);
  assert.ok(result.stderr.includes(`line ${index + 2}: tags`));
  assert.deepEqual(fs.readFileSync(dbPath), before);
  assert.deepEqual(fs.readdirSync(path.dirname(dbPath)), files);
});
