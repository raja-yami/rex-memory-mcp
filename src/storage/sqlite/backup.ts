import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { logger } from "../../core/logger.js";
import { RexError, type RexErrorCode } from "../../core/trust.js";

export const DEFAULT_MAX_PRE_MIGRATION_BACKUPS = 5;

const MIGRATION_BACKUP_REGEX =
  /^memory\.v\d+-to-v\d+\.(\d{8}T\d{9}Z)(?:-[a-z0-9]+)?\.bak\.db$/;

const PRE_REPLACE_BACKUP_REGEX =
  /^memory\.pre-replace\.(\d{8}T\d{9}Z)(?:-[a-z0-9]+)?\.bak\.db$/;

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

function createDatabaseBackup(params: {
  db: DatabaseSync;
  dbPath: string;
  sqliteVecEnabled: boolean;
  label: string;
  retentionRegex: RegExp;
  errorCode: RexErrorCode;
  actionDescription: string;
  abortMessage: string;
  backupDir?: string;
  maxBackups?: number;
}): string {
  const backupsDir = params.backupDir ?? path.join(path.dirname(params.dbPath), "backups");
  const maxBackups = Math.max(1, Math.floor(params.maxBackups ?? DEFAULT_MAX_PRE_MIGRATION_BACKUPS));
  const stamp = formatCompactUtcTimestamp();
  const baseName = `memory.${params.label}.${stamp}`;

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
      `Created ${params.label} backup '${finalPath}' (${tempStat.size} bytes, ${params.actionDescription}).`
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
      params.errorCode,
      `Unable to create ${params.label} backup for '${params.dbPath}' (${params.actionDescription}): ${detail}. ${params.abortMessage}`
    );
  }

  // Prune excess managed backups of the same family only AFTER the new backup is verified on disk.
  try {
    const entries = fs
      .readdirSync(backupsDir)
      .map((name) => {
        const match = params.retentionRegex.exec(name);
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
  return createDatabaseBackup({
    db: params.db,
    dbPath: params.dbPath,
    sqliteVecEnabled: params.sqliteVecEnabled,
    label: `v${params.fromVersion}-to-v${params.toVersion}`,
    retentionRegex: MIGRATION_BACKUP_REGEX,
    errorCode: "PRE_MIGRATION_BACKUP_FAILED",
    actionDescription: `migrating schema v${params.fromVersion} -> v${params.toVersion}`,
    abortMessage: "Migration aborted without modifying the database.",
    backupDir: params.backupDir,
    maxBackups: params.maxBackups,
  });
}

/**
 * Creates a consistent, standalone `pre-replace` backup of `memory.db` before `--import --mode replace`
 * wipes existing memories, and enforces bounded backup retention.
 *
 * Fail-safe contract: throws `RexError("PRE_REPLACE_BACKUP_FAILED", ...)` on any error so the
 * caller aborts the replace operation before deleting any rows.
 */
export function createPreReplaceBackup(params: {
  db: DatabaseSync;
  dbPath: string;
  sqliteVecEnabled: boolean;
  backupDir?: string;
  maxBackups?: number;
}): string {
  return createDatabaseBackup({
    db: params.db,
    dbPath: params.dbPath,
    sqliteVecEnabled: params.sqliteVecEnabled,
    label: "pre-replace",
    retentionRegex: PRE_REPLACE_BACKUP_REGEX,
    errorCode: "PRE_REPLACE_BACKUP_FAILED",
    actionDescription: "before --import --mode replace",
    abortMessage: "Replace aborted without modifying the database.",
    backupDir: params.backupDir,
    maxBackups: params.maxBackups,
  });
}
