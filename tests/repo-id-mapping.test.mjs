import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { registerSourceModules, session, snapshotAll, tempRoot } from "./helpers.mjs";

registerSourceModules();

const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

function runCli(args, env = {}) {
  return spawnSync(process.execPath, [path.resolve("dist/index.js"), ...args], {
    env: { ...process.env, REX_EMBEDDING_MODE: "bm25-only", ...env },
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
  });
}

function writeProjectFile(projectDir, relPath, content = "export const ok = true;\n") {
  const full = path.join(projectDir, ...relPath.split("/"));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

test("--import blocks cross-repo_id JSONL imports by default and remaps repo_id + entity graph cleanly when --from-repo or --allow-repo-remap is explicitly provided", async (t) => {
  const root = tempRoot(t, "rex-remap-import-");
  const oldProject = path.join(root, "old-location", "service-api");
  const newProject = path.join(root, "new-location", "service-api-moved");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(oldProject, { recursive: true });
  fs.mkdirSync(newProject, { recursive: true });
  writeProjectFile(newProject, "src/auth/token-guard.ts");

  let oldRepoId = "";
  let newRepoId = "";
  let newDbPath = "";

  await session({ REX_MEMORY_DIR: dataDir }, async ({ call }) => {
    const storedOld = await call("memory_store", {
      project_path: oldProject,
      entries: [
        {
          content: "AuthSessionGuard validates Ed25519 audience claims in token-guard.ts.",
          tier: "semantic",
          topic_key: "auth.ed25519_audience",
          file_paths: ["src/auth/token-guard.ts"],
          symbols: ["AuthSessionGuard"],
          source_authority: "verified_code",
        },
      ],
    });
    oldRepoId = storedOld.repoId;

    const storedNew = await call("memory_store", {
      project_path: newProject,
      entries: [
        {
          content: "Local note already recorded in relocated workspace.",
          tier: "working",
          file_paths: ["README.md"],
        },
      ],
    });
    newRepoId = storedNew.repoId;
    newDbPath = (await call("memory_status", { project_path: newProject })).dbPath;
  });

  assert.notEqual(oldRepoId, newRepoId);

  const exportFile = path.join(root, "old-export.jsonl");
  const expRun = runCli(["--export", "--project", oldProject, "--out", exportFile], {
    REX_MEMORY_DIR: dataDir,
  });
  assert.equal(expRun.status, 0, expRun.stderr);

  const beforeNewSnap = snapshotAll(newDbPath);

  // 1. Default without --allow-repo-remap or --from-repo MUST refuse and leave target DB untouched
  const blockedDefault = runCli(["--import", exportFile, "--project", newProject], {
    REX_MEMORY_DIR: dataDir,
  });
  assert.equal(blockedDefault.status, 1);
  assert.match(blockedDefault.stderr + blockedDefault.stdout, /REPO_ID_MISMATCH/);
  assert.ok((blockedDefault.stderr + blockedDefault.stdout).includes(oldRepoId));
  assert.ok((blockedDefault.stderr + blockedDefault.stdout).includes(newRepoId));
  assert.deepEqual(snapshotAll(newDbPath), beforeNewSnap);

  // 2. Mismatched --from-repo MUST also refuse and leave target DB untouched
  const blockedWrongFrom = runCli(
    ["--import", exportFile, "--project", newProject, "--from-repo", "wrong_repo_000000000000"],
    { REX_MEMORY_DIR: dataDir }
  );
  assert.equal(blockedWrongFrom.status, 1);
  assert.match(blockedWrongFrom.stderr + blockedWrongFrom.stdout, /REPO_ID_MISMATCH/);
  assert.deepEqual(snapshotAll(newDbPath), beforeNewSnap);

  // 3. Explicit --from-repo <oldRepoId> remaps memories and entity hashes to newRepoId
  const allowedFrom = runCli(
    ["--import", exportFile, "--project", newProject, "--from-repo", oldRepoId],
    { REX_MEMORY_DIR: dataDir }
  );
  assert.equal(allowedFrom.status, 0, allowedFrom.stderr);
  const summary = JSON.parse(allowedFrom.stdout);
  assert.equal(summary.ok, true);
  assert.equal(summary.repoId, newRepoId);
  assert.equal(summary.sourceRepoId, oldRepoId);
  assert.equal(summary.remappedRepoId, true);
  assert.equal(summary.imported, 1);

  // Verify 1-hop entity lookup works under the new repoId
  const { result: retrieved } = await session({ REX_MEMORY_DIR: dataDir }, ({ call }) =>
    call("memory_retrieve", {
      project_path: newProject,
      query: "AuthSessionGuard audience verification",
      active_files: ["src/auth/token-guard.ts"],
      max_tokens: 1200,
    })
  );
  assert.equal(
    retrieved.items.some((i) => i.topicKey === "auth.ed25519_audience"),
    true
  );
});

test("--map-repos lists existing databases read-only, proposes old-to-new repo_id matches, requires --confirm before merging, and never deletes source DB without explicit confirmation", async (t) => {
  const root = tempRoot(t, "rex-map-repos-");
  const oldPaymentsDir = path.join(root, "legacy-drive", "payments-api");
  const unrelatedDir = path.join(root, "legacy-drive", "marketing-site");
  const newPaymentsDir = path.join(root, "moved-workspace", "payments-api");
  const dataDir = path.join(root, "data");

  fs.mkdirSync(oldPaymentsDir, { recursive: true });
  fs.mkdirSync(unrelatedDir, { recursive: true });
  fs.mkdirSync(newPaymentsDir, { recursive: true });

  writeProjectFile(newPaymentsDir, "src/payments/ledger.ts");
  writeProjectFile(newPaymentsDir, "src/payments/webhook.ts");

  let oldPaymentsRepoId = "";
  let unrelatedRepoId = "";
  let oldPaymentsDbPath = "";

  await session({ REX_MEMORY_DIR: dataDir }, async ({ call }) => {
    const s1 = await call("memory_store", {
      project_path: oldPaymentsDir,
      entries: [
        {
          content: "Idempotent ledger postings require composite merchant_id + event_id unique key.",
          tier: "semantic",
          topic_key: "payments.ledger_idempotency",
          file_paths: ["src/payments/ledger.ts"],
          symbols: ["LedgerPostingService"],
          source_authority: "user_explicit",
        },
        {
          content: "Verify HMAC-SHA256 timestamp tolerance within 300s in webhook.ts.",
          tier: "procedural",
          topic_key: "payments.webhook_hmac",
          file_paths: ["src/payments/webhook.ts"],
          source_authority: "verified_code",
        },
      ],
    });
    oldPaymentsRepoId = s1.repoId;
    oldPaymentsDbPath = (await call("memory_status", { project_path: oldPaymentsDir })).dbPath;

    const s2 = await call("memory_store", {
      project_path: unrelatedDir,
      entries: [
        {
          content: "Hero landing banner uses static responsive WebP assets.",
          tier: "semantic",
          file_paths: ["src/pages/hero.tsx"],
        },
      ],
    });
    unrelatedRepoId = s2.repoId;
  });

  const oldDbHashBefore = sha256(oldPaymentsDbPath);

  // 1. Read-only discovery & proposal (--map-repos --project <newPaymentsDir>)
  const planRun = runCli(["--map-repos", "--project", newPaymentsDir], {
    REX_MEMORY_DIR: dataDir,
  });
  assert.equal(planRun.status, 0, planRun.stderr);
  const plan = JSON.parse(planRun.stdout);
  assert.match(plan.target.repoId, /^payments-api_/);
  assert.notEqual(plan.target.repoId, oldPaymentsRepoId);
  assert.equal(plan.target.hasDatabase, false);
  assert.equal(plan.databases.length, 2);
  assert.equal(plan.proposals.length >= 1, true);
  assert.equal(plan.proposals[0].fromRepoId, oldPaymentsRepoId);
  assert.equal(plan.proposals[0].slugMatch, true);
  assert.equal(plan.proposals[0].matchingFilesCount, 2);
  assert.equal(
    fs.existsSync(path.join(dataDir, "repos", plan.target.repoId, "memory.db")),
    false,
    "read-only --map-repos preview must not create target DB"
  );
  assert.equal(sha256(oldPaymentsDbPath), oldDbHashBefore);

  // 2. Attempting merge without --confirm MUST fail and touch nothing
  const noConfirmRun = runCli(
    ["--map-repos", "--project", newPaymentsDir, "--from", oldPaymentsRepoId],
    { REX_MEMORY_DIR: dataDir }
  );
  assert.equal(noConfirmRun.status, 1);
  assert.match(noConfirmRun.stderr, /--confirm|CONFIRMATION_REQUIRED/i);
  assert.equal(
    fs.existsSync(path.join(dataDir, "repos", plan.target.repoId, "memory.db")),
    false
  );

  // 3. Confirmed merge (--from <old> --confirm) merges memories into new repo_id AND preserves source DB
  const confirmRun = runCli(
    ["--map-repos", "--project", newPaymentsDir, "--from", oldPaymentsRepoId, "--confirm"],
    { REX_MEMORY_DIR: dataDir }
  );
  assert.equal(confirmRun.status, 0, confirmRun.stderr);
  const applied = JSON.parse(confirmRun.stdout);
  assert.equal(applied.ok, true);
  assert.equal(applied.fromRepoId, oldPaymentsRepoId);
  assert.equal(applied.toRepoId, plan.target.repoId);
  assert.equal(applied.imported, 2);
  assert.equal(applied.sourceDeleted, false);

  // Source DB is still present and byte-for-byte untouched!
  assert.equal(fs.existsSync(oldPaymentsDbPath), true);
  assert.equal(sha256(oldPaymentsDbPath), oldDbHashBefore);

  // Target DB now serves the migrated memories
  const { result: newStatus } = await session({ REX_MEMORY_DIR: dataDir }, ({ call }) =>
    call("memory_status", { project_path: newPaymentsDir })
  );
  assert.equal(newStatus.countsByTier.semantic, 1);
  assert.equal(newStatus.countsByTier.procedural, 1);
  assert.ok(unrelatedRepoId.length > 0);
});
