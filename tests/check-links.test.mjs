import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { legacyProject, registerSourceModules, session, snapshotAll, tempRoot } from "./helpers.mjs";

registerSourceModules();

const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

const directoryState = (dir) =>
  Object.fromEntries(
    fs.readdirSync(dir).sort().map((name) => {
      const full = path.join(dir, name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) return [name, `symlink:${fs.readlinkSync(full)}`];
      if (st.isDirectory()) return [name, directoryState(full)];
      if (name.endsWith("-shm")) return [name, st.size];
      return [name, sha256(full)];
    })
  );

function writeProjectFile(project, relPath, content = "export const ok = true;\n") {
  const full = path.join(project, ...relPath.split("/"));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

function makeProject(t) {
  const root = tempRoot(t, "rex-check-links-");
  const project = path.join(root, "proj");
  fs.mkdirSync(project, { recursive: true });
  return { root, project, dataDir: path.join(root, "data") };
}

test("check_links detects deleted and renamed files in original case, deduplicates active links, and ignores superseded or expired memories", async (t) => {
  const { project, dataDir } = makeProject(t);

  const intactFiles = [
    "src/Core/IntactAlpha.ts",
    "src/Core/IntactBeta.ts",
    "src/Pipeline/StageOne.ts",
    "src/Storage/SqliteStore.ts",
    "README.md",
  ];
  const deletedFiles = [
    "src/Core/DeletedOne.ts",
    "src/Legacy/DeletedTwo.ts",
    "scripts/DeletedThree.mjs",
  ];
  const renamedBefore = [
    "src/Auth/OldSessionHandler.ts",
    "src/Config/OldEnvLoader.ts",
  ];
  const renamedAfter = [
    "src/Auth/NewSessionHandler.ts",
    "src/Config/NewEnvLoader.ts",
  ];
  const supersededDeleted = "src/Obsolete/SupersededOnly.ts";
  const expiredDeleted = "src/Obsolete/ExpiredOnly.ts";

  for (const rel of [...intactFiles, ...deletedFiles, ...renamedBefore, supersededDeleted, expiredDeleted]) {
    writeProjectFile(project, rel);
  }

  let dbPath = "";
  let expiredId = "";

  await session({ REX_MEMORY_DIR: dataDir }, async ({ call }) => {
    await call("memory_store", {
      project_path: project,
      entries: [
        {
          content: "Outdated architecture pointing to SupersededOnly before replacement.",
          tier: "semantic",
          topic_key: "arch.obsolete_module",
          file_paths: [supersededDeleted],
          source_authority: "verified_code",
        },
      ],
    });

    const batch = await call("memory_store", {
      project_path: project,
      entries: [
        {
          content: "Replacement architecture replacing SupersededOnly with IntactAlpha and DeletedOne.",
          tier: "semantic",
          topic_key: "arch.obsolete_module",
          file_paths: ["src/Core/IntactAlpha.ts", "src/Core/DeletedOne.ts"],
          source_authority: "verified_code",
        },
        {
          content: "Core and pipeline contracts across mixed-case files and duplicate IntactAlpha link.",
          tier: "semantic",
          file_paths: [
            "./src/Core/IntactAlpha.ts",
            "src\\Core\\IntactBeta.ts",
            "src/Pipeline/StageOne.ts",
            "src/Legacy/DeletedTwo.ts",
          ],
          source_authority: "verified_code",
        },
        {
          content: "Storage rules, README guide, build script, and auth/config modules prior to rename.",
          tier: "procedural",
          file_paths: [
            "src/Storage/SqliteStore.ts",
            "README.md",
            "scripts/DeletedThree.mjs",
            "src/Auth/OldSessionHandler.ts",
            "src/Config/OldEnvLoader.ts",
          ],
          source_authority: "user_explicit",
        },
        {
          content: "Short-lived working note referencing ExpiredOnly before TTL expiration.",
          tier: "working",
          file_paths: [expiredDeleted],
        },
      ],
    });
    expiredId = batch.stored[3].id;
    const st = await call("memory_status", { project_path: project });
    dbPath = st.dbPath;
  });

  // Force the working memory to be expired so active-only filtering must skip it.
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("UPDATE memories SET expires_at = '2001-01-01T00:00:00.000Z' WHERE id = ?").run(expiredId);
    // Confirm entities table stored lowercase normalized names while file_paths_json preserved case.
    const entityNames = db
      .prepare("SELECT normalized_name FROM entities WHERE entity_type = 'file'")
      .all()
      .map((r) => String(r.normalized_name));
    assert.ok(entityNames.includes("src/core/deletedone.ts"));
  } finally {
    db.close();
  }

  // Delete 3 files, rename 2 files, and delete both inactive-memory files.
  for (const rel of [...deletedFiles, supersededDeleted, expiredDeleted]) {
    fs.unlinkSync(path.join(project, ...rel.split("/")));
  }
  for (let i = 0; i < renamedBefore.length; i++) {
    const from = path.join(project, ...renamedBefore[i].split("/"));
    const to = path.join(project, ...renamedAfter[i].split("/"));
    fs.renameSync(from, to);
  }

  const { result: status } = await session({ REX_MEMORY_DIR: dataDir }, ({ call }) =>
    call("memory_status", { project_path: project, check_links: true })
  );

  assert.deepEqual(status.linkHealth, {
    checked: 10,
    missing: [...deletedFiles, ...renamedBefore].sort(),
    truncated: false,
    uncheckedCount: 0,
  });
});

test("check_links is strictly read-only: preserves DB and project hashes, keeps flag-off output byte-identical, and respects not_initialized and v0.1.1 DBs", async (t) => {
  // 1. Uninitialized repository: returns not_initialized without linkHealth and creates no directory.
  const uninit = makeProject(t);
  const { result: uninitStatus } = await session({ REX_MEMORY_DIR: uninit.dataDir }, ({ call }) =>
    call("memory_status", { project_path: uninit.project, check_links: true })
  );
  assert.equal(uninitStatus.status, "not_initialized");
  assert.equal("linkHealth" in uninitStatus, false);
  assert.deepEqual(fs.readdirSync(uninit.root).sort(), ["proj"]);

  // 2. Legacy v0.1.1 database: inspects without migrating or altering file hashes.
  const legacy = await legacyProject(t, "v0.1.1-memory-384.sql");
  const legacyDbDir = path.dirname(legacy.dbPath);
  const legacyBefore = directoryState(legacyDbDir);
  const { result: legacyStatus } = await session({ REX_MEMORY_DIR: legacy.dataDir }, ({ call }) =>
    call("memory_status", { project_path: legacy.project, check_links: true })
  );
  assert.equal(legacyStatus.schemaVersion, 2);
  assert.equal(legacyStatus.migrationPending, true);
  assert.equal(typeof legacyStatus.linkHealth?.checked, "number");
  assert.equal(legacyStatus.linkHealth.truncated, false);
  assert.deepEqual(directoryState(legacyDbDir), legacyBefore);

  // 3. Schema v3 database: byte-for-byte identical JSON when check_links is omitted or false, and zero DB mutation when true.
  const { project, dataDir } = makeProject(t);
  writeProjectFile(project, "src/present.ts");
  writeProjectFile(project, "src/vanished.ts");

  let dbPath = "";
  await session({ REX_MEMORY_DIR: dataDir }, async ({ call }) => {
    await call("memory_store", {
      project_path: project,
      entries: [
        {
          content: "Module links for read-only invariance verification.",
          tier: "semantic",
          file_paths: ["src/present.ts", "src/vanished.ts"],
        },
      ],
    });
    dbPath = (await call("memory_status", { project_path: project })).dbPath;
  });
  fs.unlinkSync(path.join(project, "src", "vanished.ts"));

  const dbDir = path.dirname(dbPath);
  const dbDirBefore = directoryState(dbDir);
  const projectBefore = directoryState(project);
  const dbHashBefore = sha256(dbPath);

  const { result: calls } = await session({ REX_MEMORY_DIR: dataDir }, async ({ client }) => {
    const omittedRaw = await client.callTool({ name: "memory_status", arguments: { project_path: project } });
    const falseRaw = await client.callTool({
      name: "memory_status",
      arguments: { project_path: project, check_links: false },
    });
    const trueRaw = await client.callTool({
      name: "memory_status",
      arguments: { project_path: project, check_links: true },
    });
    return {
      omittedText: omittedRaw.content[0].text,
      falseText: falseRaw.content[0].text,
      trueJson: JSON.parse(trueRaw.content[0].text),
    };
  });

  assert.equal(calls.omittedText, calls.falseText, "check_links=false must match omitted byte-for-byte");
  assert.equal("linkHealth" in JSON.parse(calls.omittedText), false);
  assert.deepEqual(calls.trueJson.linkHealth, {
    checked: 2,
    missing: ["src/vanished.ts"],
    truncated: false,
    uncheckedCount: 0,
  });

  const stripLinkHealth = ({ linkHealth: _ignored, ...rest }) => rest;
  assert.deepEqual(stripLinkHealth(calls.trueJson), JSON.parse(calls.omittedText));

  assert.equal(sha256(dbPath), dbHashBefore);
  assert.deepEqual(directoryState(dbDir), dbDirBefore);
  assert.deepEqual(directoryState(project), projectBefore);
  assert.equal(snapshotAll(dbPath).tables.memories.length, 1);
});

test("check_links rejects escaping directory junctions/symlinks and parent traversal without probing paths outside canonicalRoot", async (t) => {
  const { root, project, dataDir } = makeProject(t);
  const outside = path.join(root, "outside-secret");
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "secret-present.txt"), "top-secret", "utf8");
  writeProjectFile(project, "src/safe.ts");

  // "junction" works without admin privileges on Windows and creates a standard symlink on Linux/macOS.
  const escapeLink = path.join(project, "escape-dir");
  fs.symlinkSync(path.resolve(outside), escapeLink, "junction");

  let dbPath = "";
  let tamperId = "";
  await session({ REX_MEMORY_DIR: dataDir }, async ({ call }) => {
    const stored = await call("memory_store", {
      project_path: project,
      entries: [
        {
          content: "Safe in-root file plus links through an escaping directory symlink/junction.",
          tier: "semantic",
          file_paths: [
            "src/safe.ts",
            "escape-dir",
            "escape-dir/secret-present.txt",
            "escape-dir/secret-absent.txt",
          ],
        },
        {
          content: "Row whose stored file_paths_json is tampered in SQLite with parent traversal and absolute paths.",
          tier: "episodic",
          file_paths: ["src/safe.ts"],
        },
      ],
    });
    tamperId = stored.stored[1].id;
    dbPath = (await call("memory_status", { project_path: project })).dbPath;
  });

  const absOutsideFile = path.join(outside, "secret-present.txt").replace(/\\/g, "/");
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("UPDATE memories SET file_paths_json = ? WHERE id = ?").run(
      JSON.stringify([
        "../outside-secret/secret-present.txt",
        "src/../../outside-secret/secret-present.txt",
        absOutsideFile,
      ]),
      tamperId
    );
  } finally {
    db.close();
  }

  const { result: status } = await session({ REX_MEMORY_DIR: dataDir }, ({ call }) =>
    call("memory_status", { project_path: project, check_links: true })
  );

  assert.deepEqual(status.linkHealth, {
    checked: 7,
    missing: [
      "../outside-secret/secret-present.txt",
      absOutsideFile,
      "escape-dir",
      "escape-dir/secret-absent.txt",
      "escape-dir/secret-present.txt",
      "src/../../outside-secret/secret-present.txt",
    ].sort(),
    truncated: false,
    uncheckedCount: 0,
  });

  // Direct unit check spying on lstatSync to prove zero filesystem probes ever cross outside project root.
  const { checkLinkHealth } = await import("../src/core/link-checker.ts");
  const realProject = fs.realpathSync.native(project);
  const touched = [];
  const origLstat = fs.lstatSync;
  fs.lstatSync = function patchedLstat(target, ...rest) {
    touched.push(path.resolve(String(target)));
    return origLstat.call(fs, target, ...rest);
  };
  try {
    const direct = checkLinkHealth(project, [
      "src/safe.ts",
      "escape-dir",
      "escape-dir/secret-present.txt",
      "escape-dir/secret-absent.txt",
      "../outside-secret/secret-present.txt",
      "src/../../outside-secret/secret-present.txt",
      absOutsideFile,
    ]);
    assert.equal(direct.checked, 7);
    assert.equal(direct.missing.length, 6);
  } finally {
    fs.lstatSync = origLstat;
  }

  for (const p of touched) {
    const rel = path.relative(realProject, p);
    assert.equal(
      rel.startsWith("..") || path.isAbsolute(rel),
      false,
      `lstatSync must never probe outside canonicalRoot, saw '${p}'`
    );
  }
});

test("check_links enforces the 500-stat cap and marks partial scans with truncated=true and uncheckedCount", async (t) => {
  const { project, dataDir } = makeProject(t);
  writeProjectFile(project, "src/existing-000.ts");

  const totalUniquePaths = 525;
  const allPaths = ["src/existing-000.ts"];
  for (let i = 1; i < totalUniquePaths; i++) {
    allPaths.push(`src/mod-${String(i % 15).padStart(2, "0")}/missing-${String(i).padStart(4, "0")}.ts`);
  }

  // Batch into entries of 25 file_paths each (schema max is 25 per entry, 20 entries per store call).
  const entries = [];
  for (let offset = 0; offset < allPaths.length; offset += 25) {
    entries.push({
      content: `Link cap batch entry covering files ${offset} through ${offset + 24}.`,
      tier: "semantic",
      file_paths: allPaths.slice(offset, offset + 25),
    });
  }

  const { result: status } = await session({ REX_MEMORY_DIR: dataDir }, async ({ call }) => {
    for (let i = 0; i < entries.length; i += 20) {
      await call("memory_store", {
        project_path: project,
        entries: entries.slice(i, i + 20),
      });
    }
    return call("memory_status", { project_path: project, check_links: true });
  });

  assert.equal(status.linkHealth.checked, 500);
  assert.equal(status.linkHealth.truncated, true);
  assert.equal(status.linkHealth.uncheckedCount, 25);
  assert.equal(status.linkHealth.checked + status.linkHealth.uncheckedCount, totalUniquePaths);
  assert.ok(status.linkHealth.missing.length >= 499 && status.linkHealth.missing.length <= 500);
});
