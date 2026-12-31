import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { logger } from "../../core/logger.js";
import { RexError } from "../../core/trust.js";

export const DEFAULT_MAX_PRE_MIGRATION_BACKUPS = 5;

const BACKUP_FILENAME_REGEX =
  /^memory\.v\d+-to-v\d+\.(\d{8}T\d{9}Z)(?:-[a-z0-9]+)?\.bak\.db$/;

export function formatCompactUtcTimestamp(date: Date = new Date()): string {
  const pad = (n: number, len = 2) => String(n).padStart(len, "0");
  return (
    `${date.getUTCFullYear()}` +
    `${pad(date.getUTCMonth() + 1)}` +
    `${pad(date.getUTCDate())}T` +
    `${pad(date.getUTCHours())}` +
    `${pad(date.getUTCMinutes())}` +
    `${pad(date.getUTCSeconds())}` +
    `${pad(date.getUTCMilliseconds(), 3)}Z`
  );
}

/**
 * Creates a consistent, standalone pre-migration backup of `memory.db` before any DDL or schema
 * migration runs, and enforces bounded backup retention.
 *
 * Fail-safe contract: throws `RexError("PRE_MIGRATION_BACKUP_FAILED", ...)` on any error so the
 * caller aborts initialization before modifying `memory.db`.
 */
export function createPreMigrationBackup(params: {
  db: DatabaseSync;
  dbPath: string;
  sqliteVecEnabled: boolean;
  fromVersion: number;
  toVersion: number;
  backupDir?: string;
  maxBackups?: number;
}): string {
  const backupsDir = params.backupDir ?? path.join(path.dirname(params.dbPath), "backups");
  const maxBackups = Math.max(1, Math.floor(params.maxBackups ?? DEFAULT_MAX_PRE_MIGRATION_BACKUPS));
  const stamp = formatCompactUtcTimestamp();
  const baseName = `memory.v${params.fromVersion}-to-v${params.toVersion}.${stamp}`;

  let finalPath = "";
  let tempPath = "";

  try {
    fs.mkdirSync(backupsDir, { recursive: true });
    const dirStat = fs.lstatSync(backupsDir);
    if (!dirStat.isDirectory()) {
      throw new Error(`Backup path '${backupsDir}' is not a directory.`);
    }

    finalPath = path.join(backupsDir, `${baseName}.bak.db`);
    if (fs.existsSync(finalPath)) {
      const suffix = crypto.randomBytes(3).toString("hex");
      finalPath = path.join(backupsDir, `${baseName}-${suffix}.bak.db`);
    }
    tempPath = `${finalPath}.tmp-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;

    if (params.sqliteVecEnabled) {
      params.db.prepare("VACUUM INTO ?").run(tempPath);
    } else {
      try {
        params.db.prepare("VACUUM INTO ?").run(tempPath);
      } catch (vacErr) {
        logger.debug("VACUUM INTO fallback to direct file copy (virtual table module unloaded)", vacErr);
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
        fs.copyFileSync(params.dbPath, tempPath);
      }
    }

    const tempStat = fs.statSync(tempPath);
    if (!tempStat.isFile() || tempStat.size <= 0) {
      throw new Error(`Generated backup '${tempPath}' is empty.`);
    }

    fs.renameSync(tempPath, finalPath);
    tempPath = "";

    logger.info(
      `Created pre-migration backup '${finalPath}' (${tempStat.size} bytes, v${params.fromVersion} -> v${params.toVersion}).`
    );
  } catch (err) {
    if (tempPath) {
      try {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      } catch (cleanupErr) {
        logger.debug(`Failed cleaning up partial backup '${tempPath}'`, cleanupErr);
      }
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new RexError(
      "PRE_MIGRATION_BACKUP_FAILED",
      `Unable to create pre-migration backup for '${params.dbPath}' before migrating schema v${params.fromVersion} -> v${params.toVersion}: ${detail}. Migration aborted without modifying the database.`
    );
  }

  // Prune excess managed backups only AFTER the new backup is verified on disk.
  try {
    const entries = fs
      .readdirSync(backupsDir)
      .map((name) => {
        const match = BACKUP_FILENAME_REGEX.exec(name);
        return match ? { name, stamp: match[1]! } : null;
      })
      .filter((x): x is { name: string; stamp: string } => x !== null)
      .sort((a, b) =>
        a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0
      );

    while (entries.length > maxBackups) {
      const oldest = entries.shift()!;
      const oldFull = path.join(backupsDir, oldest.name);
      if (oldFull === finalPath) continue;
      fs.unlinkSync(oldFull);
    }
  } catch (pruneErr) {
    logger.warn(`Unable to prune old backups in '${backupsDir}'`, pruneErr);
  }

  return finalPath;
}
