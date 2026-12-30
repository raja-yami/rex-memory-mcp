import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fact, readOnly, registerSourceModules, session, snapshotAll, tempWorkspace } from "./helpers.mjs";

registerSourceModules();

// Task 1.11 (decision 1.12, docs/decisions/0003): REX_MAX_AUTHORITY rejects, it does not lower.

const entry = (content, source_authority) => ({ ...fact(content), ...(source_authority ? { source_authority } : {}) });

function setup(t) {
  const base = tempWorkspace(t);
  const project = path.join(base, "proj");
  fs.mkdirSync(project);
  return { base, project, data: path.join(base, "data") };
}

async function rejected(client, args) {
  const result = await client.callTool({ name: "memory_store", arguments: args });
  assert.equal(result.isError, true, JSON.stringify(result));
  const body = JSON.parse(result.content[0].text);
  assert.equal(body.code, "AUTHORITY_EXCEEDS_LIMIT");
  assert.equal(body.tool, "memory_store");
  return body.error;
}

test("a batch with one entry above the limit is rejected as a whole, before any write", async (t) => {
  const { project, data } = setup(t);
  await session({ REX_MEMORY_DIR: data, REX_MAX_AUTHORITY: "verified_code" }, async ({ client, call }) => {
    const first = await call("memory_store", {
      project_path: project,
      entries: [entry("allowed inferred fact alpha", "agent_inferred"), entry("allowed verified fact beta", "verified_code")],
    });
    assert.equal(first.stored.length, 2);
    const { dbPath } = await call("memory_status", { project_path: project });
    const before = snapshotAll(dbPath);
    assert.equal(before.tables.memories.length, 2);

    const message = await rejected(client, {
      project_path: project,
      entries: [
        entry("gamma would be fine on its own", "agent_inferred"),
        entry("delta would be fine on its own", "verified_code"),
        entry("epsilon claims too much", "user_explicit"),
      ],
    });
    // The message names the field, the value sent, the limit and both ways out.
    assert.match(message, /^AUTHORITY_EXCEEDS_LIMIT: /);
    assert.match(message, /entries\[2\]\.source_authority/);
    assert.match(message, /'user_explicit'/);
    assert.match(message, /limit 'verified_code'/);
    assert.match(message, /REX_MAX_AUTHORITY/);
    assert.match(message, /Nothing was stored/);
    assert.match(message, /Resend the batch with source_authority 'verified_code' or lower/);
    assert.match(message, /ask the operator to change REX_MAX_AUTHORITY/);

    const after = snapshotAll(dbPath);
    assert.equal(after.tables.memories.length, 2, "row count must not change");
    assert.deepEqual(after, before, "the database must be identical after the rejected batch");
  });
});

test("the message counts further offenders and still names the first", async (t) => {
  const { project, data } = setup(t);
  await session({ REX_MEMORY_DIR: data, REX_MAX_AUTHORITY: "agent_inferred" }, async ({ client }) => {
    const message = await rejected(client, {
      project_path: project,
      entries: [entry("zeta fine", "agent_inferred"), entry("eta over", "verified_code"), entry("theta over", "user_explicit")],
    });
    assert.match(message, /entries\[1\]\.source_authority is 'verified_code'/);
    assert.match(message, /1 more entries in this batch also exceed it/);
  });
});

test("authority equal to or below the limit is accepted, including the default", async (t) => {
  const { project, data } = setup(t);
  await session({ REX_MEMORY_DIR: data, REX_MAX_AUTHORITY: "verified_code" }, async ({ call }) => {
    const stored = await call("memory_store", {
      project_path: project,
      entries: [entry("iota with default authority"), entry("kappa inferred", "agent_inferred"), entry("lambda verified", "verified_code")],
    });
    assert.equal(stored.stored.length, 3);
  });
  await session({ REX_MEMORY_DIR: data, REX_MAX_AUTHORITY: "agent_inferred" }, async ({ call }) => {
    const stored = await call("memory_store", { project_path: project, entries: [entry("mu with default authority"), entry("nu inferred", "agent_inferred")] });
    assert.equal(stored.stored.length, 2);
  });
  await session({ REX_MEMORY_DIR: data, REX_MAX_AUTHORITY: "user_explicit" }, async ({ call }) => {
    const stored = await call("memory_store", { project_path: project, entries: [entry("xi explicit", "user_explicit")] });
    assert.equal(stored.stored.length, 1);
  });
});

test("a rejected batch creates no repository directory", async (t) => {
  const { project, data } = setup(t);
  await session({ REX_MEMORY_DIR: data, REX_MAX_AUTHORITY: "agent_inferred" }, async ({ client }) => {
    await rejected(client, { project_path: project, entries: [entry("omicron too high", "verified_code")] });
    assert.equal(fs.existsSync(path.join(data, "repos")), false);
  });
});

test("without the option nothing changes: any authority is stored", async (t) => {
  const { project, data } = setup(t);
  for (const value of [undefined, "", "   "]) {
    const env = { REX_MEMORY_DIR: data, ...(value === undefined ? {} : { REX_MAX_AUTHORITY: value }) };
    await session(env, async ({ call }) => {
      const stored = await call("memory_store", {
        project_path: project,
        entries: [entry(`pi under ${JSON.stringify(value)}`, "user_explicit"), entry(`rho under ${JSON.stringify(value)}`, "verified_code")],
      });
      assert.equal(stored.stored.length, 2);
    });
  }
});

test("a value that is not an authority level stops the server at start", async (t) => {
  const { data } = setup(t);
  for (const bad of ["admin", "user-explicit", "3", "verified_code,user_explicit"]) {
    const run = spawnSync(process.execPath, [path.resolve("dist/index.js")], {
      env: { ...process.env, REX_MEMORY_DIR: data, REX_MAX_AUTHORITY: bad },
      input: "",
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.equal(run.status, 1, `REX_MAX_AUTHORITY=${bad} must stop the server (stderr: ${run.stderr})`);
    assert.match(run.stderr, /Invalid REX_MAX_AUTHORITY/);
    assert.ok(run.stderr.includes(`'${bad}'`));
    assert.match(run.stderr, /user_explicit, verified_code, agent_inferred/);
  }
});

test("parsing trims and ignores letter case, and returns nothing when unset", async () => {
  const { parseMaxAuthority } = await import("../src/config/env.ts");
  assert.equal(parseMaxAuthority(undefined), undefined);
  assert.equal(parseMaxAuthority(""), undefined);
  assert.equal(parseMaxAuthority("  Verified_Code "), "verified_code");
  assert.equal(parseMaxAuthority("user_explicit"), "user_explicit");
  assert.throws(() => parseMaxAuthority("nope"), /Invalid REX_MAX_AUTHORITY 'nope'/);
});

test("memory_store is the only tool whose input carries an authority (guard for future tools)", async (t) => {
  const { data } = setup(t);
  await session({ REX_MEMORY_DIR: data }, async ({ client }) => {
    const { tools } = await client.listTools();
    const holders = [];
    const walk = (node, toolName) => {
      if (!node || typeof node !== "object") return;
      for (const [key, value] of Object.entries(node)) {
        if (key === "properties" && value && typeof value === "object") {
          for (const name of Object.keys(value)) if (/authority/i.test(name)) holders.push(toolName);
        }
        walk(value, toolName);
      }
    };
    for (const tool of tools) walk(tool.inputSchema, tool.name);
    assert.deepEqual([...new Set(holders)], ["memory_store"], "a new tool that accepts authority needs the REX_MAX_AUTHORITY check");
  });
});

// Task 1.14: memory_resolve_conflict with resolution "merge" stores its entry as user_explicit.
// With REX_MAX_AUTHORITY set, that entry must not be above the limit (min of the two).
async function mergedAuthority(t, limit) {
  const { project, data } = setup(t);
  const env = { REX_MEMORY_DIR: data, ...(limit ? { REX_MAX_AUTHORITY: limit } : {}) };
  const { result } = await session(env, async ({ call }) => {
    const first = await call("memory_store", {
      project_path: project,
      entries: [entry("merge source one about retry policy", "agent_inferred"), entry("merge source two about retry policy", "agent_inferred")],
    });
    const merged = await call("memory_resolve_conflict", {
      project_path: project,
      resolution: "merge",
      losing_ids: first.stored.map((s) => s.id),
      merged_content: "Consolidated retry policy: three attempts with backoff",
    });
    const { dbPath } = await call("memory_status", { project_path: project });
    const db = readOnly(dbPath);
    try {
      return db.prepare("SELECT source_authority, status FROM memories WHERE id = ?").get(merged.activeId);
    } finally {
      db.close();
    }
  });
  return result;
}
test("a merge entry is capped at REX_MAX_AUTHORITY instead of being stored as user_explicit", async (t) => {
  for (const limit of ["agent_inferred", "verified_code"]) {
    const row = await mergedAuthority(t, limit);
    assert.equal(row.status, "active");
    assert.equal(row.source_authority, limit, `merge entry must not be above the limit '${limit}'`);
  }
});
test("without a limit, or with the limit at user_explicit, a merge entry stays user_explicit", async (t) => {
  for (const limit of [undefined, "user_explicit"]) {
    const row = await mergedAuthority(t, limit);
    assert.equal(row.status, "active");
    assert.equal(row.source_authority, "user_explicit");
  }
});

// Task 1.15: a merge creates a new entry, which cannot carry an authority above REX_MAX_AUTHORITY.
// Sources stored earlier with a higher authority make the merge fail instead of lowering them silently.
async function seedVerified(project, data) {
  return session({ REX_MEMORY_DIR: data }, async ({ call }) => {
    const r = await call("memory_store", {
      project_path: project,
      entries: [
        { ...fact("Retries use exponential backoff in the client"), source_authority: "verified_code" },
        { ...fact("Retry delay doubles after each failed attempt"), source_authority: "verified_code" },
      ],
    });
    return r.stored.map((s) => s.id);
  }).then((s) => s.result);
}
test("a merge of memories above REX_MAX_AUTHORITY is rejected with a clear error and changes nothing", async (t) => {
  const { project, data } = setup(t);
  const ids = await seedVerified(project, data);
  await session({ REX_MEMORY_DIR: data, REX_MAX_AUTHORITY: "agent_inferred" }, async ({ client, call }) => {
    const { dbPath } = await call("memory_status", { project_path: project });
    const before = snapshotAll(dbPath);
    const result = await client.callTool({
      name: "memory_resolve_conflict",
      arguments: { project_path: project, resolution: "merge", losing_ids: ids, merged_content: "Retries use exponential backoff and the delay doubles each attempt" },
    });
    assert.equal(result.isError, true, JSON.stringify(result));
    const body = JSON.parse(result.content[0].text);
    assert.equal(body.code, "AUTHORITY_EXCEEDS_LIMIT");
    assert.equal(body.tool, "memory_resolve_conflict");
    assert.match(body.error, /^AUTHORITY_EXCEEDS_LIMIT: /);
    assert.ok(body.error.includes(ids[0]), "names the memory above the limit");
    assert.match(body.error, /'verified_code'/);
    assert.match(body.error, /limit 'agent_inferred'/);
    assert.match(body.error, /REX_MAX_AUTHORITY/);
    assert.match(body.error, /Nothing was merged/);
    assert.match(body.error, /keep_winner/);
    assert.match(body.error, /invalidate_all/);
    assert.deepEqual(snapshotAll(dbPath), before, "the database must be identical after the rejected merge");
  });
});
test("keep_winner and a merge within the limit still work on memories stored with a higher authority", async (t) => {
  const { project, data } = setup(t);
  const [a, b] = await seedVerified(project, data);
  await session({ REX_MEMORY_DIR: data, REX_MAX_AUTHORITY: "agent_inferred" }, async ({ call }) => {
    const kept = await call("memory_resolve_conflict", { project_path: project, resolution: "keep_winner", winning_id: a, losing_ids: [b] });
    assert.equal(kept.activeId, a);
  });
  // A limit at or above the sources lets the merge through.
  const { project: p2, data: d2 } = setup(t);
  const sources = await seedVerified(p2, d2);
  await session({ REX_MEMORY_DIR: d2, REX_MAX_AUTHORITY: "verified_code" }, async ({ call }) => {
    const merged = await call("memory_resolve_conflict", { project_path: p2, resolution: "merge", losing_ids: sources, merged_content: "Retries use exponential backoff and the delay doubles each attempt" });
    assert.ok(merged.activeId);
  });
});