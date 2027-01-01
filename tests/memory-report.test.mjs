import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { legacyProject, registerSourceModules, session, snapshotAll, tempRoot } from "./helpers.mjs";

registerSourceModules();

const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

function runCli(args, env = {}) {
  return spawnSync(process.execPath, [path.resolve("dist/index.js"), ...args], {
    env: { ...process.env, REX_EMBEDDING_MODE: "bm25-only", ...env },
    encoding: "utf8",
  });
}

function snapshotCopy(t, srcDbPath) {
  const copyDir = tempRoot(t, "rex-report-snap-");
  const copyPath = path.join(copyDir, "memory.db");
  fs.copyFileSync(srcDbPath, copyPath);
  return snapshotAll(copyPath);
}

function directoryState(dir) {
  return Object.fromEntries(
    fs
      .readdirSync(dir)
      .sort()
      .map((name) => [name, sha256(path.join(dir, name))])
  );
}

test("CLI --report is byte-for-byte deterministic across markdown, json, and mermaid outputs and surfaces diagnostics", async (t) => {
  const root = tempRoot(t, "rex-report-det-");
  const project = path.join(root, "repo");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(path.join(project, "src", "auth"), { recursive: true });
  fs.writeFileSync(path.join(project, "src", "auth", "jwt.ts"), "export const jwt = true;\n", "utf8");
  fs.writeFileSync(path.join(project, "src", "auth", "session.ts"), "export const session = true;\n", "utf8");

  await session({ REX_MEMORY_DIR: dataDir }, async ({ call }) => {
    // Supersede chain on auth.strategy
    await call("memory_store", {
      project_path: project,
      entries: [
        {
          content: "Legacy auth strategy uses opaque cookies stored in Redis cluster.",
          tier: "semantic",
          topic_key: "auth.strategy",
          file_paths: ["src/auth/jwt.ts"],
          source_authority: "agent_inferred",
        },
        {
          content: "Current auth strategy uses short-lived JWT access tokens signed with Ed25519.",
          tier: "semantic",
          topic_key: "auth.strategy",
          file_paths: ["src/auth/jwt.ts", "src/auth/session.ts"],
          source_authority: "verified_code",
        },
        {
          content: "Never log raw JWT bearer tokens inside middleware handlers.",
          tier: "procedural",
          topic_key: "auth.logging",
          file_paths: ["src/auth/jwt.ts"],
          source_authority: "user_explicit",
        },
        {
          content: "Investigating token refresh race condition during concurrent tab requests.",
          tier: "working",
          file_paths: ["src/auth/session.ts"],
          source_authority: "agent_inferred",
        },
      ],
    });

    // Trigger an unresolved conflict via lower-authority non-episodic entry on same topic_key
    await call("memory_store", {
      project_path: project,
      entries: [
        {
          content: "Draft note proposing long-lived 30-day JWT tokens without refresh rotation.",
          tier: "semantic",
          topic_key: "auth.logging",
          file_paths: ["src/auth/jwt.ts"],
          source_authority: "agent_inferred",
        },
      ],
    });
  });

  const md1 = runCli(["--report", "--project", project, "--check-integrity"], { REX_MEMORY_DIR: dataDir });
  const md2 = runCli(["--report", "--project", project, "--check-integrity"], { REX_MEMORY_DIR: dataDir });
  assert.equal(md1.status, 0, md1.stderr);
  assert.equal(md2.status, 0, md2.stderr);
  assert.equal(md1.stdout, md2.stdout, "default markdown report must be byte-for-byte deterministic");
  assert.match(md1.stdout, /# Rex Memory Diagnostic Report:/);
  assert.match(md1.stdout, /src\/auth\/jwt\.ts/);
  assert.match(md1.stdout, /Hot Modules/);
  assert.match(md1.stdout, /Unresolved Conflicts/);
  assert.match(md1.stdout, /Unread Active Memories/);
  assert.match(md1.stdout, /Supersede Chains/);
  assert.match(md1.stdout, /Integrity:.*PASS/);

  const json1 = runCli(["--report", "--project", project, "--format", "json", "--check-integrity"], { REX_MEMORY_DIR: dataDir });
  const json2 = runCli(["--report", "--project", project, "--format", "json", "--check-integrity"], { REX_MEMORY_DIR: dataDir });
  assert.equal(json1.status, 0, json1.stderr);
  assert.equal(json2.status, 0, json2.stderr);
  assert.equal(json1.stdout, json2.stdout, "json report must be byte-for-byte deterministic");

  const parsed = JSON.parse(json1.stdout);
  assert.equal(parsed.integrity.ok, true);
  assert.ok(parsed.provenanceCounts && typeof parsed.provenanceCounts === "object");
  assert.equal(parsed.hotModules[0].filePath, "src/auth/jwt.ts");
  assert.ok(parsed.hotModules[0].activeMemoryCount >= 2);
  assert.ok(parsed.unresolvedConflicts.length >= 1);
  assert.ok(parsed.unreadActiveMemories.length >= 1);
  assert.ok(parsed.supersedeChains.length >= 1);
  assert.equal(parsed.supersedeChains[0].topicKey, "auth.strategy");
  assert.equal(parsed.supersedeChains[0].supersededIds.length, 1);

  const mer1 = runCli(["--report", "--project", project, "--mermaid"], { REX_MEMORY_DIR: dataDir });
  const mer2 = runCli(["--report", "--project", project, "--mermaid"], { REX_MEMORY_DIR: dataDir });
  assert.equal(mer1.status, 0, mer1.stderr);
  assert.equal(mer2.status, 0, mer2.stderr);
  assert.equal(mer1.stdout, mer2.stdout, "mermaid markdown report must be byte-for-byte deterministic");
  assert.match(mer1.stdout, /```mermaid\nflowchart LR/);
  assert.match(mer1.stdout, /src\/auth\/jwt\.ts/);

  // Privacy warning is present in both formats.
  assert.match(md1.stdout, /> \[!WARNING\]\n> \*\*Privacy:\*\* Unredacted memory previews/);
  assert.equal(parsed.integrityCheck, "performed");
  assert.match(parsed.warning, /^Unredacted memory previews/);

  // Integrity check is opt-in: without --check-integrity it is reported as skipped, never as a fake PASS.
  const defaultMd = runCli(["--report", "--project", project], { REX_MEMORY_DIR: dataDir });
  assert.equal(defaultMd.status, 0, defaultMd.stderr);
  assert.match(defaultMd.stdout, /Integrity:\*\* skipped \(opt-in: pass `--check-integrity`\)/);
  assert.doesNotMatch(defaultMd.stdout, /Integrity:.*PASS/);
  const defaultJson = JSON.parse(
    runCli(["--report", "--project", project, "--format", "json"], { REX_MEMORY_DIR: dataDir }).stdout
  );
  assert.equal(defaultJson.integrityCheck, "skipped");
  assert.equal(Object.hasOwn(defaultJson, "integrity"), false);
  assert.match(defaultJson.warning, /^Unredacted memory previews/);

  // Stdout only (ADR 0004 #9): --out is rejected and nothing is written to disk.
  const outFile = path.join(root, "MEMORY_REPORT.md");
  const outRes = runCli(["--report", "--project", project, "--out", outFile], { REX_MEMORY_DIR: dataDir });
  assert.equal(outRes.status, 1);
  assert.match(outRes.stderr, /Unknown option '--out' for --report/);
  assert.equal(outRes.stdout, "");
  assert.equal(fs.existsSync(outFile), false);
});

test("CLI --report --check-links reports missing files and warns clearly on partial scans (>500 unique paths)", async (t) => {
  const root = tempRoot(t, "rex-report-links-");
  const project = path.join(root, "repo-small");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(path.join(project, "src"), { recursive: true });
  fs.writeFileSync(path.join(project, "src", "alive-a.ts"), "export const a = 1;\n", "utf8");
  fs.writeFileSync(path.join(project, "src", "alive-b.ts"), "export const b = 2;\n", "utf8");

  await session({ REX_MEMORY_DIR: dataDir }, async ({ call }) => {
    await call("memory_store", {
      project_path: project,
      entries: [
        {
          content: "Tracks two existing modules and two removed modules.",
          tier: "semantic",
          file_paths: ["src/alive-a.ts", "src/alive-b.ts", "src/deleted-a.ts", "src/deleted-b.ts"],
        },
      ],
    });
  });

  const smallRes = runCli(["--report", "--project", project, "--check-links", "--format", "json"], {
    REX_MEMORY_DIR: dataDir,
  });
  assert.equal(smallRes.status, 0, smallRes.stderr);
  const smallJson = JSON.parse(smallRes.stdout);
  assert.equal(smallJson.linkHealth.checked, 4);
  assert.deepEqual([...smallJson.linkHealth.missing].sort(), ["src/deleted-a.ts", "src/deleted-b.ts"]);
  assert.equal(smallJson.linkHealth.truncated, false);
  assert.equal(smallJson.linkHealth.uncheckedCount, 0);

  // Now create a repo with 525 unique active file paths (21 memories x 25 paths)
  const bigProject = path.join(root, "repo-big");
  fs.mkdirSync(path.join(bigProject, "mod"), { recursive: true });
  const entries = [];
  for (let m = 0; m < 21; m++) {
    const filePaths = [];
    for (let f = 0; f < 25; f++) {
      const idx = m * 25 + f;
      filePaths.push(`mod/file-${String(idx).padStart(3, "0")}.ts`);
    }
    entries.push({
      content: `Batch ${m} tracks twenty-five unique module files for link cap testing.`,
      tier: "semantic",
      file_paths: filePaths,
    });
  }

  await session({ REX_MEMORY_DIR: dataDir }, async ({ call }) => {
    await call("memory_store", { project_path: bigProject, entries: entries.slice(0, 15) });
    await call("memory_store", { project_path: bigProject, entries: entries.slice(15) });
  });

  const bigJsonRes = runCli(["--report", "--project", bigProject, "--check-links", "--format", "json"], {
    REX_MEMORY_DIR: dataDir,
  });
  assert.equal(bigJsonRes.status, 0, bigJsonRes.stderr);
  const bigJson = JSON.parse(bigJsonRes.stdout);
  assert.equal(bigJson.linkHealth.checked, 500);
  assert.equal(bigJson.linkHealth.truncated, true);
  assert.equal(bigJson.linkHealth.uncheckedCount, 25);

  const bigMdRes = runCli(["--report", "--project", bigProject, "--check-links", "--format", "markdown"], {
    REX_MEMORY_DIR: dataDir,
  });
  assert.equal(bigMdRes.status, 0, bigMdRes.stderr);
  assert.match(bigMdRes.stdout, /truncated:\s*`?true`?/i);
  assert.match(bigMdRes.stdout, /uncheckedCount:\s*`?25`?/i);
  assert.match(bigMdRes.stdout, /partial/i);
});

test("CLI --report stays strictly read-only on legacy v2 DB, refuses not_initialized, and enforces REX_ALLOWED_ROOTS", async (t) => {
  const { project, dataDir, dbPath } = await legacyProject(t, "v0.1.1-memory-384.sql");
  const dbDir = path.dirname(dbPath);
  const dirBefore = directoryState(dbDir);
  const snapBefore = snapshotCopy(t, dbPath);

  const legacyRes = runCli(["--report", "--project", project, "--check-links", "--format", "json"], {
    REX_MEMORY_DIR: dataDir,
  });
  assert.equal(legacyRes.status, 0, legacyRes.stderr);
  const legacyJson = JSON.parse(legacyRes.stdout);
  assert.equal(legacyJson.schemaVersion, 2);
  assert.equal(legacyJson.migrationPending, true);
  assert.ok(legacyJson.provenanceCounts.unknown > 0);
  assert.deepEqual(directoryState(dbDir), dirBefore, "must not create WAL/SHM/backups files");
  assert.deepEqual(snapshotCopy(t, dbPath), snapBefore, "must not mutate legacy v2 DB");

  // Uninitialized repository: must refuse cleanly without creating any directory/file
  const emptyRoot = tempRoot(t, "rex-report-empty-");
  const emptyProject = path.join(emptyRoot, "no-db-proj");
  const emptyDataDir = path.join(emptyRoot, "empty-data");
  fs.mkdirSync(emptyProject, { recursive: true });
  const emptyRes = runCli(["--report", "--project", emptyProject], { REX_MEMORY_DIR: emptyDataDir });
  assert.equal(emptyRes.status, 1);
  assert.match(emptyRes.stderr, /not_initialized/i);
  assert.equal(fs.existsSync(emptyDataDir), false, "must not create REX_MEMORY_DIR on not_initialized");

  // REX_ALLOWED_ROOTS enforcement
  const allowedDir = path.join(emptyRoot, "allowed-only");
  fs.mkdirSync(allowedDir, { recursive: true });
  const deniedRes = runCli(["--report", "--project", project], {
    REX_MEMORY_DIR: dataDir,
    REX_ALLOWED_ROOTS: allowedDir,
  });
  assert.equal(deniedRes.status, 1);
  assert.match(deniedRes.stderr, /PROJECT_PATH_NOT_ALLOWED/);
});
