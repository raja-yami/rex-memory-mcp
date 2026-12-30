import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { registerSourceModules, session, tempWorkspace } from "./helpers.mjs";

registerSourceModules();

// Task 1.10: REX_ALLOWED_ROOTS limits which project paths Rex accepts.

const mkdir = (...parts) => {
  const dir = path.join(...parts);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

// Directory symlink (a junction on Windows, which needs no privilege). Fails the test with the
// reason when the platform refuses, instead of silently skipping the escape checks.
function link(target, at) {
  try {
    fs.symlinkSync(target, at, "junction");
  } catch (err) {
    assert.fail(`cannot create a directory link at ${at}: ${err.code ?? err.message}`);
  }
}

function layout(t) {
  const base = tempWorkspace(t);
  return { base, allowed: mkdir(base, "allowed"), outside: mkdir(base, "outside") };
}

async function resolverFor(roots) {
  const { RepoResolver } = await import("../src/core/repo-resolver.ts");
  return new RepoResolver({ allowedRoots: roots });
}

function assertNotAllowed(fn, { mention, hide = [] }) {
  assert.throws(fn, (err) => {
    assert.equal(err.code, "PROJECT_PATH_NOT_ALLOWED");
    assert.match(err.message, /^PROJECT_PATH_NOT_ALLOWED: /);
    assert.match(err.message, /REX_ALLOWED_ROOTS/);
    assert.match(err.message, /project_path inside an allowed root/);
    for (const value of mention) assert.ok(err.message.includes(value), `message should mention ${value}`);
    for (const value of hide) assert.ok(!err.message.toLowerCase().includes(value.toLowerCase()), `message must not leak ${value}`);
    return true;
  });
}

test("paths inside an allowed root are accepted, paths outside are rejected with a clear error", async (t) => {
  const { base, allowed, outside } = layout(t);
  const second = mkdir(base, "second");
  const resolver = await resolverFor([allowed, second]);

  const project = mkdir(allowed, "app", "service");
  assert.ok(resolver.resolve(allowed).repoId);
  assert.ok(resolver.resolve(project).repoId);
  assert.ok(resolver.resolve(path.join(allowed, "not-created-yet", "x")).repoId);
  assert.ok(resolver.resolve(second).repoId);

  assertNotAllowed(() => resolver.resolve(outside), { mention: [outside], hide: [allowed, second] });
  // A sibling that only shares a name prefix is not inside the root.
  assertNotAllowed(() => resolver.resolve(mkdir(base, "allowed-evil")), { mention: ["allowed-evil"], hide: [second] });
  assertNotAllowed(() => resolver.resolve(base), { mention: [base] });
});

test("the feature is off when no roots are configured", async (t) => {
  const { outside } = layout(t);
  const { RepoResolver } = await import("../src/core/repo-resolver.ts");
  const { loadConfig, parseAllowedRoots } = await import("../src/config/env.ts");
  const plain = new RepoResolver();
  assert.equal(new RepoResolver({ allowedRoots: [] }).resolve(outside).repoId, plain.resolve(outside).repoId);
  assert.equal(plain.resolve(path.join(outside, "missing")).resolutionSource, "explicit_arg");
  assert.deepEqual(parseAllowedRoots(undefined), []);
  assert.deepEqual(parseAllowedRoots(""), []);
  assert.deepEqual(parseAllowedRoots(` ${path.delimiter} `), []);
  const saved = process.env.REX_ALLOWED_ROOTS;
  delete process.env.REX_ALLOWED_ROOTS;
  t.after(() => { if (saved !== undefined) process.env.REX_ALLOWED_ROOTS = saved; });
  assert.deepEqual(loadConfig().allowedRoots, []);
});

test("REX_ALLOWED_ROOTS is split on the platform delimiter and must hold absolute paths", async (t) => {
  const { allowed, outside } = layout(t);
  const { parseAllowedRoots } = await import("../src/config/env.ts");
  assert.deepEqual(parseAllowedRoots(`${allowed}${path.delimiter} ${outside} ${path.delimiter}`), [allowed, outside]);
  assert.throws(() => parseAllowedRoots(`${allowed}${path.delimiter}relative${path.sep}dir`), /not an absolute path/);
});

test("'..' segments cannot climb out of an allowed root", async (t) => {
  const { base, allowed, outside } = layout(t);
  const resolver = await resolverFor([allowed]);
  const climbing = allowed + path.sep + ".." + path.sep + "outside";
  assertNotAllowed(() => resolver.resolve(climbing), { mention: [".."] });
  assertNotAllowed(() => resolver.resolve(allowed + path.sep + ".." + path.sep + ".." + path.sep + path.basename(base)), { mention: [".."] });
  // A '..' that stays inside the root is fine.
  mkdir(allowed, "a", "b");
  assert.equal(resolver.resolve(path.join(allowed, "a", "b", "..")).canonicalRoot, resolver.resolve(path.join(allowed, "a")).canonicalRoot);
  assert.ok(fs.existsSync(outside));
});

test("a symlink that leaves the root is rejected, also for paths below it that do not exist yet", async (t) => {
  const { allowed, outside } = layout(t);
  const escape = path.join(allowed, "escape");
  link(outside, escape);
  const resolver = await resolverFor([allowed]);
  assertNotAllowed(() => resolver.resolve(escape), { mention: ["escape"], hide: [outside] });
  assertNotAllowed(() => resolver.resolve(path.join(escape, "new-dir", "deeper")), { mention: ["new-dir"], hide: [outside] });
  // A symlink that stays inside is fine.
  const real = mkdir(allowed, "real");
  const alias = path.join(allowed, "alias");
  link(real, alias);
  assert.equal(resolver.resolve(alias).canonicalRoot, resolver.resolve(real).canonicalRoot);
});

test("an allowed root that is itself reached through a symlink still matches", async (t) => {
  const { base, allowed } = layout(t);
  const alias = path.join(base, "alias");
  link(allowed, alias);
  const project = mkdir(allowed, "proj");
  assert.ok((await resolverFor([alias])).resolve(project).repoId);
  assert.ok((await resolverFor([allowed])).resolve(path.join(alias, "proj")).repoId);
});

function outsideOfAll(base) {
  return path.join(base, "elsewhere");
}
test("the Git root Rex would use must be inside the allowed roots too", async (t) => {
  const { allowed } = layout(t);
  // Repository root = allowed. A project below it resolves to the root, which is allowed.
  mkdir(allowed, ".git");
  const inner = mkdir(allowed, "packages", "web");
  assert.equal((await resolverFor([allowed])).resolve(inner).repoId, (await resolverFor([])).resolve(inner).repoId);
  // The allowed root sits inside a repository whose root is above it: the repository root is outside.
  const { base } = layout(t);
  mkdir(base, ".git");
  const deep = mkdir(base, "work", "app");
  const narrow = await resolverFor([path.join(base, "work")]);
  // Task 1.16: when the Git root is what fails, the message names that root as the repository root
  // (an ancestor of the path sent), so the operator can see why. It never lists the allowed roots.
  // Compare on the last folder name only: Git and path.resolve can spell the same root differently (8.3 names on Windows).
  const rootName = path.basename(base).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  assertNotAllowed(() => narrow.resolve(deep), { mention: ["app"], hide: [path.join(base, ".git")] });
  assert.throws(() => narrow.resolve(deep), (err) => {
    assert.match(err.message, new RegExp(`Git repository root '[^']*${rootName}'`));
    return true;
  });
  // A path that fails on its own does not get a repository root in the message.
  assert.throws(() => narrow.resolve(outsideOfAll(base)), (err) => {
    assert.ok(!err.message.includes("Git repository root"), err.message);
    return true;
  });
});

test("workspace roots from the MCP client are checked as well", async (t) => {
  const { allowed, outside } = layout(t);
  const resolver = await resolverFor([allowed]);
  resolver.setMcpRoots([outside]);
  assertNotAllowed(() => resolver.resolve(), { mention: [outside, "MCP client"], hide: [allowed] });
  resolver.setMcpRoots([allowed]);
  assert.ok(resolver.resolve().repoId);
  // An explicit path is still judged on its own.
  assertNotAllowed(() => resolver.resolve(outside), { mention: [outside] });
});

test("matching ignores letter case on Windows only", async (t) => {
  const { allowed } = layout(t);
  const resolver = await resolverFor([allowed]);
  const shouted = path.join(allowed.toUpperCase(), "Proj");
  if (process.platform === "win32") {
    assert.ok(resolver.resolve(shouted).repoId);
  } else if (process.platform === "linux") {
    assertNotAllowed(() => resolver.resolve(shouted), { mention: [] });
  }
});

test("through the server: outside paths fail with a code, nothing is created, inside paths work", async (t) => {
  const { base, allowed, outside } = layout(t);
  const data = path.join(base, "data");
  const env = { REX_MEMORY_DIR: data, REX_ALLOWED_ROOTS: [allowed, mkdir(base, "other")].join(path.delimiter) };
  const project = mkdir(allowed, "proj");
  await session(env, async ({ client, call }) => {
    const fail = async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, true, JSON.stringify(result));
      const body = JSON.parse(result.content[0].text);
      assert.equal(body.code, "PROJECT_PATH_NOT_ALLOWED");
      assert.equal(body.tool, name);
      assert.ok(body.error.startsWith("PROJECT_PATH_NOT_ALLOWED: "));
      assert.ok(body.error.includes(outside));
      assert.ok(!body.error.includes(allowed));
      return body;
    };
    await fail("memory_status", { project_path: outside });
    await fail("memory_store", { project_path: outside, entries: [{ content: "must not be stored", tier: "semantic" }] });
    await fail("memory_retrieve", { project_path: outside, query: "anything" });
    await fail("memory_prune", { project_path: outside, dry_run: true });
    await fail("memory_prune", { project_path: outside });
    await fail("memory_resolve_conflict", { project_path: outside, losing_ids: ["mem_x"], resolution: "invalidate_all" });
    assert.equal(fs.existsSync(path.join(data, "repos")), false, "no repository directory may be created for a rejected path");

    const stored = await call("memory_store", { project_path: project, entries: [{ content: "inside the allowed root", tier: "semantic" }] });
    assert.equal(stored.stored.length, 1);
    assert.equal((await call("memory_status", { project_path: project })).repoId, stored.repoId);
  });
});

test("through the server: a working directory outside the roots is rejected when no path is sent", async (t) => {
  const { base, allowed } = layout(t);
  const client = new Client({ name: "roots-tester", version: "1" });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve("dist/index.js")],
    // The temp directory itself is outside `allowed` and is not deleted by this test, so Windows can not block cleanup.
    cwd: os.tmpdir(),
    env: { ...process.env, REX_MEMORY_DIR: path.join(base, "data"), REX_EMBEDDING_MODE: "bm25-only", REX_ALLOWED_ROOTS: allowed },
    stderr: "pipe",
  }));
  const result = await client.callTool({ name: "memory_status", arguments: {} });
  assert.equal(result.isError, true);
  assert.equal(JSON.parse(result.content[0].text).code, "PROJECT_PATH_NOT_ALLOWED");
  assert.equal(fs.existsSync(path.join(base, "data", "repos")), false);
});

test("without the option the server accepts any path as before", async (t) => {
  const { base, outside } = layout(t);
  await session({ REX_MEMORY_DIR: path.join(base, "data"), REX_ALLOWED_ROOTS: "" }, async ({ call }) => {
    const stored = await call("memory_store", { project_path: outside, entries: [{ content: "no restriction configured", tier: "semantic" }] });
    assert.equal(stored.stored.length, 1);
  });
});

test("a relative root stops the server at start", (t) => {
  const { base } = layout(t);
  const run = spawnSync(process.execPath, [path.resolve("dist/index.js")], {
    env: { ...process.env, REX_MEMORY_DIR: path.join(base, "data"), REX_ALLOWED_ROOTS: "relative/dir" },
    input: "",
    encoding: "utf8",
    timeout: 20_000,
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /REX_ALLOWED_ROOTS/);
  assert.match(run.stderr, /not an absolute path/);
});
