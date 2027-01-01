import { indexIdentity } from "../embeddings/profiles.js";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type { RexConfig } from "../config/env.js";
import { SqliteStorageAdapter } from "../storage/sqlite/sqlite-adapter.js";
import type {
  DiscoveredRepoDatabase,
  RepoIdMappingPlan,
  RepoIdMappingProposal,
  ResolvedRepoIdentity,
} from "../types/memory.js";
import { checkLinkHealth } from "./link-checker.js";
import { logger } from "./logger.js";
import { formatExportJsonl } from "./memory-export.js";

const REPO_ID_SAFE_REGEX = /^[a-zA-Z0-9._-]{1,120}$/;

export function isValidRepoIdName(repoId: string): boolean {
  return REPO_ID_SAFE_REGEX.test(repoId) && !repoId.includes("..");
}

export function extractRepoSlug(repoId: string): string {
  const match = /^(.+)_[0-9a-f]{12}$/i.exec(repoId);
  return (match?.[1] ?? repoId).toLowerCase();
}

function openReadOnlySqlite(dbPath: string): DatabaseSync {
  const inUse = fs.existsSync(`${dbPath}-wal`) || fs.existsSync(`${dbPath}-shm`);
  const db = inUse
    ? new DatabaseSync(dbPath, { readOnly: true })
    : new DatabaseSync(`${pathToFileURL(dbPath).href}?immutable=1`, { readOnly: true });
  db.exec("PRAGMA query_only = ON;");
  return db;
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch (err) {
    logger.debug("Invalid JSON string array in repo-mapper discovery", err);
    return [];
  }
}

/**
 * Scans `<reposDir>/* /memory.db` strictly read-only without creating side files or migrating schemas.
 */
export function discoverRepoDatabases(
  reposDir: string
): Array<DiscoveredRepoDatabase & { sampleActiveFiles: string[] }> {
  if (!fs.existsSync(reposDir)) return [];

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(reposDir, { withFileTypes: true });
  } catch (err) {
    logger.debug(`Unable to list reposDir '${reposDir}'`, err);
    return [];
  }

  const results: Array<DiscoveredRepoDatabase & { sampleActiveFiles: string[] }> = [];
  const sortedNames = entries
    .filter((e) => e.isDirectory() && isValidRepoIdName(e.name))
    .map((e) => e.name)
    .sort();

  for (const dirName of sortedNames) {
    const dbPath = path.join(reposDir, dirName, "memory.db");
    let st: fs.Stats;
    try {
      st = fs.lstatSync(dbPath);
      if (st.isSymbolicLink() || !st.isFile() || st.size === 0) continue;
    } catch (err) {
      logger.debug(`Skipping missing or unreadable DB path '${dbPath}'`, err);
      continue;
    }

    let db: DatabaseSync | null = null;
    try {
      db = openReadOnlySqlite(dbPath);
      const hasMemories = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memories'")
        .get();
      if (!hasMemories) continue;

      const schemaVersion = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
      const totalMemories = Number(
        db.prepare("SELECT COUNT(*) AS n FROM memories WHERE repo_id = ?").get(dirName)?.n ?? 0
      );
      const activeMemories = Number(
        db
          .prepare(
            `SELECT COUNT(*) AS n FROM memories
             WHERE repo_id = ?
               AND status = 'active'
               AND (expires_at IS NULL OR expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now'))`
          )
          .get(dirName)?.n ?? 0
      );
      const latestRow = db
        .prepare("SELECT MAX(updated_at) AS latest FROM memories WHERE repo_id = ?")
        .get(dirName);
      const latestUpdatedAt =
        latestRow?.latest !== null && latestRow?.latest !== undefined
          ? String(latestRow.latest)
          : null;

      const fileRows = db
        .prepare(
          `SELECT file_paths_json FROM memories
           WHERE repo_id = ?
             AND status = 'active'
             AND file_paths_json != '[]'
           ORDER BY updated_at DESC
           LIMIT 50`
        )
        .all(dirName);

      const seenFiles = new Set<string>();
      const sampleActiveFiles: string[] = [];
      for (const r of fileRows) {
        for (const fp of parseJsonStringArray(String(r.file_paths_json ?? "[]"))) {
          if (!seenFiles.has(fp) && sampleActiveFiles.length < 100) {
            seenFiles.add(fp);
            sampleActiveFiles.push(fp);
          }
        }
      }

      results.push({
        repoId: dirName,
        slug: extractRepoSlug(dirName),
        dbPath,
        dbSizeBytes: st.size,
        schemaVersion,
        activeMemories,
        totalMemories,
        latestUpdatedAt,
        sampleActiveFiles,
      });
    } catch (err) {
      logger.debug(`Skipping unreadable repository database '${dbPath}'`, err);
    } finally {
      try {
        db?.close();
      } catch (closeErr) {
        logger.debug(`Error closing read-only discovery handle for '${dbPath}'`, closeErr);
      }
    }
  }

  return results;
}

/**
 * Lists existing databases in `reposDir` and proposes old -> new `repo_id` matches for `target`
 * based on repository slug similarity and existing file paths under `target.canonicalRoot`.
 */
export function buildRepoMappingPlan(
  reposDir: string,
  target: ResolvedRepoIdentity,
  targetHasDatabase: boolean
): RepoIdMappingPlan {
  const discovered = discoverRepoDatabases(reposDir);
  const targetSlug = extractRepoSlug(target.repoId);
  const proposals: RepoIdMappingProposal[] = [];

  for (const item of discovered) {
    if (item.repoId === target.repoId || item.totalMemories === 0) continue;
    const slugMatch = item.slug === targetSlug;
    const linkCheck =
      item.sampleActiveFiles.length > 0
        ? checkLinkHealth(target.canonicalRoot, item.sampleActiveFiles, 100)
        : { checked: 0, missing: [], truncated: false, uncheckedCount: 0 };
    const matchingFilesCount = Math.max(0, linkCheck.checked - linkCheck.missing.length);
    const score = (slugMatch ? 50 : 0) + matchingFilesCount * 10;

    if (slugMatch || matchingFilesCount > 0) {
      proposals.push({
        fromRepoId: item.repoId,
        toRepoId: target.repoId,
        slugMatch,
        matchingFilesCount,
        checkedFilesCount: linkCheck.checked,
        activeMemories: item.activeMemories,
        totalMemories: item.totalMemories,
        score,
      });
    }
  }

  proposals.sort(
    (a, b) =>
      b.score - a.score ||
      b.activeMemories - a.activeMemories ||
      (a.fromRepoId < b.fromRepoId ? -1 : a.fromRepoId > b.fromRepoId ? 1 : 0)
  );

  return {
    target: {
      repoId: target.repoId,
      slug: targetSlug,
      canonicalRoot: target.canonicalRoot,
      hasDatabase: targetHasDatabase,
    },
    databases: discovered.map(({ sampleActiveFiles: _omit, ...rest }) => rest),
    proposals,
  };
}

/**
 * Exports a legacy database directory `<reposDir>/<fromRepoId>/memory.db` strictly read-only into JSONL.
 */
export function exportLegacyRepoToJsonl(
  config: RexConfig,
  fromRepoId: string
): string {
  const trimmed = fromRepoId.trim();
  if (!isValidRepoIdName(trimmed)) {
    throw new Error(`Invalid source repo_id '${fromRepoId}'.`);
  }
  const dbPath = path.join(config.reposDir, trimmed, "memory.db");
  if (!fs.existsSync(dbPath)) {
    throw new Error(`Source database for repo_id '${trimmed}' does not exist at '${dbPath}'.`);
  }

  const adapter = new SqliteStorageAdapter({
    repoId: trimmed,
    canonicalRoot: "",
    dbPath,
    embeddingDims: config.embeddingDims,
    embeddingModel: indexIdentity(config),
    busyTimeoutMs: config.sqliteBusyTimeoutMs,
    cacheSizeKib: config.sqliteCacheSizeKib,
    readOnly: true,
  });

  try {
    if (!adapter.isInitialized()) {
      throw new Error(`Source database '${trimmed}' is not initialized.`);
    }
    const snapshot = adapter.exportSnapshot({
      displayName: extractRepoSlug(trimmed),
      canonicalRoot: "",
    });
    return formatExportJsonl(snapshot);
  } finally {
    adapter.close();
  }
}
