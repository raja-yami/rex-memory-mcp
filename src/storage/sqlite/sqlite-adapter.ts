import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { pathToFileURL } from "node:url";
import * as sqliteVec from "sqlite-vec";
import { logger } from "../../core/logger.js";
import { deriveFallbackEntityLinks } from "../../core/memory-import.js";
import { normalizeRelativeFilePath } from "../../core/repo-resolver.js";
import { estimateTokens } from "../../core/token-budget.js";
import { memoryContentHash } from "../../core/content-hash.js";
import { AUTHORITY_RANK } from "../../types/memory.js";
import type {
  ResolveConflictInput,
  ResolveConflictResult,
  ConsolidationCandidateCluster,
  DiagnosticStorageSummary,
  EmbeddingStatus,
  EntityType,
  ExportedAuditRecord,
  ExportedEntityRecord,
  ExportedMemoryEdgeRecord,
  ExportedMemoryEntityRecord,
  HotModuleEntry,
  ImportMode,
  IntegrityReport,
  LinkProvenance,
  MemoryEdgeType,
  MemoryRecord,
  MemoryStatus,
  MemoryTier,
  ParsedImportBundle,
  RepositoryExportSnapshot,
  ResolvedRepoIdentity,
  SourceAuthority,
  SupersedeChainDiagnostic,
  UnreadMemoryDiagnostic,
  UnresolvedConflictDiagnostic,
} from "../../types/memory.js";
import type {
  EmbeddingIndexState,
  IMemoryStorageAdapter,
  LexicalSearchHit,
  PersistMemoryInput,
  StorageStatsSnapshot,
  VectorSearchHit,
} from "../interfaces.js";
import {
  createPreMigrationBackup,
  createPreReplaceBackup,
  DEFAULT_MAX_PRE_MIGRATION_BACKUPS,
} from "./backup.js";
import {
  buildVecTableDdl,
  CORE_SQLITE_DDL,
  CURRENT_SQLITE_SCHEMA_VERSION,
  EMBEDDING_SCHEMA_VERSION,
  LEGACY_EMBEDDING_DIMS,
  LEGACY_EMBEDDING_MODEL,
  MEMORIES_FTS_DDL,
  parseVecTableDimensions,
  REX_META_DDL,
} from "./schema.js";

export interface SqliteAdapterOptions {
  repoId: string;
  canonicalRoot: string;
  dbPath: string;
  embeddingDims: number;
  /** Configured embedding model ID. Defaults to the v0.1.x model when omitted. */
  embeddingModel?: string;
  busyTimeoutMs: number;
  cacheSizeKib: number;
  /** Maximum retained automatic pre-migration backups per repository (default: 5). */
  maxBackups?: number;
  /**
   * Open for inspection only: never creates the directory or file, never migrates, never writes DDL,
   * and never loads `sqlite-vec`. Throws when the database file does not exist.
   */
  readOnly?: boolean;
}

type SqlRow = Record<string, SQLOutputValue>;

// ISO timestamps use millisecond precision in UTC.
const LIVE = "status = 'active' AND (expires_at IS NULL OR expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now'))";
const LIVE_JOIN = "m.status = 'active' AND (m.expires_at IS NULL OR m.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now'))";

/**
 * Opens an existing database without writing to it or creating any file.
 * A WAL-mode database normally needs a `-shm` file, which SQLite creates on a read-only connection.
 * When neither `-wal` nor `-shm` exists, no process has the database open, so it is opened
 * `immutable` (no locking, no side files). Otherwise a normal read-only connection reads the WAL.
 */
function openReadOnlyDatabase(dbPath: string): DatabaseSync {
  if (!fs.existsSync(dbPath)) throw new Error(`No database exists at ${dbPath}.`);
  const inUse = fs.existsSync(`${dbPath}-wal`) || fs.existsSync(`${dbPath}-shm`);
  return inUse
    ? new DatabaseSync(dbPath, { readOnly: true })
    : new DatabaseSync(`${pathToFileURL(dbPath).href}?immutable=1`, { readOnly: true });
}

function sqliteVecAvailable(): boolean {
  try {
    return fs.existsSync(sqliteVec.getLoadablePath());
  } catch (err) {
    logger.debug("sqlite-vec loadable path unavailable", err);
    return false;
  }
}

let nextGeneration = 0;
// Embedding mismatches are logged once per process and database, not on every reconnect.
const warnedMismatches = new Set<string>();

export class SqliteStorageAdapter implements IMemoryStorageAdapter {
  public readonly connectionGeneration = ++nextGeneration;
  public readonly repoId: string;
  public readonly canonicalRoot: string;
  public readonly readOnly: boolean;

  private readonly dbPath: string;
  private readonly embeddingDims: number;
  private readonly embeddingModel: string;
  private readonly maxBackups: number;
  private readonly db: DatabaseSync;
  private sqliteVecEnabled = false;
  private embeddingIndex: EmbeddingIndexState = {
    status: "ok",
    indexDimensions: LEGACY_EMBEDDING_DIMS,
    indexModel: LEGACY_EMBEDDING_MODEL,
  };
  private closed = false;
  private writing = false;

  constructor(options: SqliteAdapterOptions) {
    this.repoId = options.repoId;
    this.canonicalRoot = options.canonicalRoot;
    this.dbPath = options.dbPath;
    this.embeddingDims = options.embeddingDims;
    this.embeddingModel = options.embeddingModel ?? LEGACY_EMBEDDING_MODEL;
    this.maxBackups = options.maxBackups ?? DEFAULT_MAX_PRE_MIGRATION_BACKUPS;
    this.readOnly = options.readOnly === true;

    if (this.readOnly) {
      this.db = openReadOnlyDatabase(this.dbPath);
    } else {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
      this.db = new DatabaseSync(this.dbPath, { allowExtension: true });
    }

    try {
      if (this.readOnly) this.initializeReadOnly(options);
      else this.initialize(options);
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  private initialize(options: SqliteAdapterOptions): void {
    try {
      sqliteVec.load(this.db);
      this.sqliteVecEnabled = true;
    } catch (err) {
      this.sqliteVecEnabled = false;
      logger.warn(
        `sqlite-vec native extension unavailable for repo '${this.repoId}'; falling back to exact Float32Array scan.`,
        err
      );
    } finally {
      this.db.enableLoadExtension(false);
    }

    this.db.exec(`
      PRAGMA busy_timeout = ${Math.max(500, Math.floor(options.busyTimeoutMs))};
      PRAGMA temp_store = MEMORY;
      PRAGMA foreign_keys = ON;
      PRAGMA cache_size = -${Math.max(2000, Math.floor(options.cacheSizeKib))};
    `);

    // A database without a `memories` table is new. Every other database predates this open
    // and, if it has no `rex_meta`, was built by v0.1.x with the legacy embedding configuration.
    const preexisting = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memories'").get()
    );
    if (preexisting) {
      const pending = this.detectPendingMigration();
      if (pending.required) {
        createPreMigrationBackup({
          db: this.db,
          dbPath: this.dbPath,
          sqliteVecEnabled: this.sqliteVecEnabled,
          fromVersion: pending.currentVersion,
          toVersion: CURRENT_SQLITE_SCHEMA_VERSION,
          maxBackups: options.maxBackups ?? DEFAULT_MAX_PRE_MIGRATION_BACKUPS,
        });
      }
    }

    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
    `);

    // FTS creation belongs to the migration so a missing v2 index remains detectable.
    this.db.exec(CORE_SQLITE_DDL);
    this.ensureSchemaMigrations(preexisting);

    if (this.sqliteVecEnabled) {
      // Only creates the table when it is missing, using the dimension recorded in rex_meta.
      this.db.exec(buildVecTableDdl(this.readEmbeddingMeta()?.dims ?? this.embeddingDims));
    }
    this.evaluateEmbeddingIndex();
    this.ensureActiveHashIndex();
  }

  /** Inspection setup: no extension, no DDL, no migration, and no journal mode change. */
  private initializeReadOnly(options: SqliteAdapterOptions): void {
    // The extension is not loaded, so report whether it could be. Nothing here queries `memories_vec`.
    this.sqliteVecEnabled = sqliteVecAvailable();
    this.db.exec(`
      PRAGMA busy_timeout = ${Math.max(500, Math.floor(options.busyTimeoutMs))};
      PRAGMA query_only = ON;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -${Math.max(2000, Math.floor(options.cacheSizeKib))};
    `);
    if (this.isInitialized()) this.evaluateEmbeddingIndex();
  }

  /** False for an empty file or a file without Rex tables. Only a read-only adapter can see that. */
  public isInitialized(): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memories'").get());
  }

  /** The `user_version` stored in the file, and whether opening it for writing would migrate it. */
  public getSchemaInfo(): { schemaVersion: number; migrationPending: boolean } {
    const schemaVersion = Number(this.db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
    const hasProvenance = this.isInitialized() ? this.hasMemoryEntityProvenanceColumn() : true;
    return {
      schemaVersion,
      migrationPending: schemaVersion < CURRENT_SQLITE_SCHEMA_VERSION || !hasProvenance,
    };
  }

  private ensureActiveHashIndex(): void {
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_active_hash'").get()) return;
    // Repair legacy duplicates before enforcing uniqueness. Preserve audited history.
    this.writeBatch(() => {
      this.deduplicateActiveMemories(false);
      this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_active_hash
        ON memories(repo_id, content_hash) WHERE status = 'active'`);
    });
  }

  public writeBatch(fn: () => undefined): void {
    this.runInTransaction(() => {
      this.archiveExpiredMemories(new Date().toISOString(), false);
      fn();
    });
  }

  private requireActive(ids: readonly string[]): MemoryRecord[] {
    const records = this.getMemoriesByIds(ids);
    const now = new Date().toISOString();
    if (records.length !== new Set(ids).size ||
        records.some((r) => r.status !== "active" || (r.expiresAt && r.expiresAt <= now))) {
      throw new Error("All target IDs must exist and be active in this repository.");
    }
    return records;
  }

  public validateSupersedeTargets(ids: readonly string[], authority: SourceAuthority): void {
    if (!ids.length) return;
    for (const target of this.requireActive(ids)) {
      if (AUTHORITY_RANK[authority] < AUTHORITY_RANK[target.sourceAuthority]) {
        throw new Error("Insufficient authority for supersedes_ids. Use memory_resolve_conflict.");
      }
    }
  }

  public getDataVersion(): number {
    const row = this.db.prepare("PRAGMA data_version").get();
    return Number(row?.data_version ?? 0);
  }

  public findByContentHash(contentHash: string): MemoryRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM memories
         WHERE repo_id = ? AND content_hash = ? AND ${LIVE}
         ORDER BY updated_at DESC LIMIT 1`
      )
      .get(this.repoId, contentHash);
    return row ? mapRowToRecord(row) : null;
  }

  public findActiveByTopicKey(topicKey: string): MemoryRecord[] {
    const normalizedTopic = topicKey.trim().toLowerCase();
    if (!normalizedTopic) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM memories
         WHERE repo_id = ? AND ${LIVE} AND lower(topic_key) = ?
         ORDER BY updated_at DESC`
      )
      .all(this.repoId, normalizedTopic);
    return rows.map(mapRowToRecord);
  }

  public getMemoriesByIds(ids: readonly string[]): MemoryRecord[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => "?").join(", ");
    const rows = this.db
      .prepare(`SELECT * FROM memories WHERE repo_id = ? AND id IN (${placeholders})`)
      .all(this.repoId, ...ids);
    return rows.map(mapRowToRecord);
  }

  public listMemories(filter?: {
    statuses?: MemoryStatus[];
    tiers?: MemoryTier[];
    sessionId?: string;
    conflictOnly?: boolean;
    limit?: number;
  }): MemoryRecord[] {
    const clauses: string[] = ["repo_id = ?"];
    const params: Array<string | number> = [this.repoId];

    if (filter?.statuses && filter.statuses.length > 0) {
      clauses.push(`status IN (${filter.statuses.map(() => "?").join(", ")})`);
      params.push(...filter.statuses);
      if (filter.statuses.includes("active")) clauses.push(`(status != 'active' OR (${LIVE}))`);
    }

    if (filter?.tiers && filter.tiers.length > 0) {
      clauses.push(`tier IN (${filter.tiers.map(() => "?").join(", ")})`);
      params.push(...filter.tiers);
    }

    if (filter?.sessionId) {
      clauses.push("session_id = ?");
      params.push(filter.sessionId);
    }

    if (filter?.conflictOnly) {
      clauses.push("conflict_flagged = 1");
    }

    const limit = Math.max(1, Math.min(filter?.limit ?? 100, 1000));
    params.push(limit);

    const rows = this.db
      .prepare(
        `SELECT * FROM memories
         WHERE ${clauses.join(" AND ")}
         ORDER BY updated_at DESC
         LIMIT ?`
      )
      .all(...params);

    return rows.map(mapRowToRecord);
  }

  public persistAtomic(input: PersistMemoryInput): MemoryRecord {
    const { id, candidate, vector, supersedeIds, conflictWithIds } = input;
    // On an embedding mismatch the vector is dropped and the row stays pending.
    const normalizedVec = vector && this.vectorsUsable() ? normalizeL2(vector) : null;
    const embeddingStatus: EmbeddingStatus = normalizedVec
      ? "ready"
      : candidate.requiresEmbedding
        ? "pending"
        : "skipped";
    const vecBytes = normalizedVec ? float32ToBytes(normalizedVec) : null;
    const hasConflict = conflictWithIds.length > 0 ? 1 : 0;
    const now = candidate.timestamp;

    this.runInTransaction(() => {
      this.validateSupersedeTargets(supersedeIds, candidate.sourceAuthority);
      this.db
        .prepare(
          `INSERT INTO memories (
            id, repo_id, session_id, tier, status, topic_key, content, content_hash,
            token_count, source_authority, validity_score, conflict_flagged, superseded_by,
            file_paths_json, symbols_json, tags_json, embedding_status, embedding_blob,
            access_count, created_at, updated_at, expires_at
          ) VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
        )
        .run(
          id,
          this.repoId,
          candidate.sessionId ?? null,
          candidate.tier,
          candidate.topicKey ?? null,
          candidate.normalizedContent,
          candidate.contentHash,
          candidate.estimatedTokens,
          candidate.sourceAuthority,
          candidate.validityScore,
          hasConflict,
          JSON.stringify(candidate.filePaths),
          JSON.stringify(candidate.symbols),
          JSON.stringify(candidate.tags),
          embeddingStatus,
          vecBytes,
          now,
          now,
          candidate.expiresAt
        );

      this.db
        .prepare(
          `INSERT INTO memories_fts (
            memory_id, topic_key, symbols_text, file_paths_text, tags_text, content
          ) VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          candidate.topicKey ?? "",
          candidate.symbols.join(" "),
          candidate.filePaths.join(" "),
          candidate.tags.join(" "),
          candidate.normalizedContent
        );

      if (this.sqliteVecEnabled && vecBytes) {
        this.db.prepare("DELETE FROM memories_vec WHERE memory_id = ?").run(id);
        this.db
          .prepare("INSERT INTO memories_vec (memory_id, embedding) VALUES (?, ?)")
          .run(id, vecBytes);
      }

      for (const filePath of new Set(candidate.filePaths.map((file) => file.toLowerCase()))) {
        const entityId = this.upsertEntity("file", filePath);
        const prov = candidate.linkProvenance?.files[filePath] ?? "unknown";
        this.insertMemoryEntity(id, entityId, "MODIFIES_FILE", prov);
      }
      for (const sym of candidate.symbols) {
        const entityId = this.upsertEntity("symbol", sym.toLowerCase());
        const prov = candidate.linkProvenance?.symbols[sym.toLowerCase()] ?? "unknown";
        this.insertMemoryEntity(id, entityId, "MENTIONS_SYMBOL", prov);
      }
      for (const errCode of candidate.errorCodes) {
        const entityId = this.upsertEntity("error_code", errCode.toLowerCase());
        const prov = candidate.linkProvenance?.errorCodes[errCode.toLowerCase()] ?? "unknown";
        this.insertMemoryEntity(id, entityId, "MENTIONS_SYMBOL", prov);
      }
      if (candidate.topicKey) {
        const entityId = this.upsertEntity("topic", candidate.topicKey.toLowerCase());
        this.insertMemoryEntity(id, entityId, "MENTIONS_SYMBOL", "explicit");
      }

      if (supersedeIds.length > 0) {
        this.transitionStatusesInternal(supersedeIds, "superseded", {
          supersededBy: id,
          clearConflictFlag: true,
          reason: "Automatically superseded by newer authoritative memory",
          timestamp: now,
        });
        for (const oldId of supersedeIds) {
          this.insertEdge(id, oldId, "SUPERSEDES", now);
        }
      }

      if (conflictWithIds.length > 0) {
        const flagStmt = this.db.prepare(
          `UPDATE memories SET conflict_flagged = 1, updated_at = ? WHERE repo_id = ? AND id = ?`
        );
        for (const existingId of conflictWithIds) {
          flagStmt.run(now, this.repoId, existingId);
          this.insertEdge(id, existingId, "CONFLICTS_WITH", now);
          this.insertAudit(
            id,
            "CONFLICT_DETECTED",
            null,
            "active",
            existingId,
            "Ambiguous semantic overlap detected during store",
            now
          );
        }
      }

      this.insertAudit(id, "CREATED", null, "active", null, `Tier=${candidate.tier}`, now);
    });

    const created = this.getMemoriesByIds([id])[0];
    if (!created) {
      throw new Error(`Failed reading back persisted memory '${id}'`);
    }
    return created;
  }

  public touchMemoryAccess(ids: readonly string[], timestamp = new Date().toISOString()): void {
    if (ids.length === 0) return;
    const placeholders = ids.map(() => "?").join(", ");
    this.db
      .prepare(
        `UPDATE memories
         SET access_count = access_count + 1
         WHERE repo_id = ? AND id IN (${placeholders})`
      )
      .run(this.repoId, ...ids);
    void timestamp;
  }

  public searchVector(
    queryVector: Float32Array,
    options: {
      limit: number;
      tiers?: MemoryTier[];
      includeHistory?: boolean;
    }
  ): VectorSearchHit[] {
    if (!this.vectorsUsable()) return [];
    const normQuery = normalizeL2(queryVector);
    const limit = Math.max(1, Math.min(options.limit, 100));

    if (this.sqliteVecEnabled) {
      const overfetch = Math.min(250, limit * 4);
      const vecRows = this.db
        .prepare(
          `SELECT memory_id, distance
           FROM memories_vec
           WHERE embedding MATCH ? AND k = ?
           ORDER BY distance ASC`
        )
        .all(float32ToBytes(normQuery), overfetch);

      if (vecRows.length === 0) return [];

      const candidateIds = vecRows.map((r) => String(r.memory_id));
      const placeholders = candidateIds.map(() => "?").join(", ");
      const filterClauses = [`repo_id = ?`, `id IN (${placeholders})`];
      const params: string[] = [this.repoId, ...candidateIds];

      if (!options.includeHistory) {
        filterClauses.push(LIVE);
      }
      if (options.tiers && options.tiers.length > 0) {
        filterClauses.push(`tier IN (${options.tiers.map(() => "?").join(", ")})`);
        params.push(...options.tiers);
      }

      const allowedRows = this.db
        .prepare(`SELECT id FROM memories WHERE ${filterClauses.join(" AND ")}`)
        .all(...params);
      const allowedSet = new Set(allowedRows.map((r) => String(r.id)));

      const results: VectorSearchHit[] = [];
      for (const row of vecRows) {
        const memoryId = String(row.memory_id);
        if (!allowedSet.has(memoryId)) continue;
        const d = Number(row.distance);
        const cosine = Math.max(-1, Math.min(1, 1 - (d * d) / 2));
        results.push({ memoryId, similarity: cosine });
        if (results.length >= limit) break;
      }
      return results;
    }

    const clauses = ["repo_id = ?", "embedding_blob IS NOT NULL"];
    const params: string[] = [this.repoId];
    if (!options.includeHistory) {
      clauses.push(LIVE);
    }
    if (options.tiers && options.tiers.length > 0) {
      clauses.push(`tier IN (${options.tiers.map(() => "?").join(", ")})`);
      params.push(...options.tiers);
    }

    const blobRows = this.db
      .prepare(`SELECT id, embedding_blob FROM memories WHERE ${clauses.join(" AND ")}`)
      .all(...params);

    const scored: VectorSearchHit[] = [];
    for (const row of blobRows) {
      if (!(row.embedding_blob instanceof Uint8Array)) continue;
      const vec = bytesToFloat32(row.embedding_blob);
      if (vec.length !== normQuery.length) continue;
      let dot = 0;
      for (let i = 0; i < normQuery.length; i++) {
        dot += normQuery[i]! * vec[i]!;
      }
      scored.push({ memoryId: String(row.id), similarity: Math.max(-1, Math.min(1, dot)) });
    }

    scored.sort((a, b) => b.similarity - a.similarity);
    return scored.slice(0, limit);
  }

  public searchLexical(
    queryText: string,
    options: {
      limit: number;
      tiers?: MemoryTier[];
      includeHistory?: boolean;
    }
  ): LexicalSearchHit[] {
    const ftsQuery = buildSafeFts5Query(queryText);
    if (!ftsQuery) return [];

    const limit = Math.max(1, Math.min(options.limit, 100));
    const clauses = ["m.repo_id = ?", "memories_fts MATCH ?"];
    const params: Array<string | number> = [this.repoId, ftsQuery];

    if (!options.includeHistory) {
      clauses.push(LIVE_JOIN);
    }
    if (options.tiers && options.tiers.length > 0) {
      clauses.push(`m.tier IN (${options.tiers.map(() => "?").join(", ")})`);
      params.push(...options.tiers);
    }

    params.push(limit);

    try {
      const rows = this.db
        .prepare(
          `SELECT m.id AS memory_id,
                  bm25(memories_fts, 0.0, 6.0, 5.0, 4.0, 2.5, 1.0) AS raw_bm25
           FROM memories_fts
           JOIN memories m ON m.id = memories_fts.memory_id
           WHERE ${clauses.join(" AND ")}
           ORDER BY raw_bm25 ASC
           LIMIT ?`
        )
        .all(...params);

      return rows.map((row) => ({
        memoryId: String(row.memory_id),
        bm25Rank: Math.abs(Number(row.raw_bm25)),
      }));
    } catch (err) {
      logger.debug("FTS5 query execution skipped on edge-case token", err);
      return [];
    }
  }

  public findMemoriesByEntities(
    filePaths: readonly string[],
    symbols: readonly string[],
    includeHistory = false
  ): string[] {
    const normalizedNames: string[] = [];
    for (const fp of filePaths) {
      const clean = normalizeRelativeFilePath(fp, this.canonicalRoot).toLowerCase();
      if (clean) normalizedNames.push(clean);
    }
    for (const sym of symbols) {
      const clean = sym.trim().toLowerCase();
      if (clean) normalizedNames.push(clean);
    }

    if (normalizedNames.length === 0) return [];
    const uniqueNames = [...new Set(normalizedNames)].slice(0, 40);
    const placeholders = uniqueNames.map(() => "?").join(", ");
    const statusClause = includeHistory ? "" : `AND ${LIVE_JOIN}`;

    const rows = this.db
      .prepare(
        `SELECT DISTINCT m.id
         FROM entities e
         JOIN memory_entities me ON me.entity_id = e.id
         JOIN memories m ON m.id = me.memory_id
         WHERE e.repo_id = ?
           AND e.normalized_name IN (${placeholders})
           ${statusClause}
         ORDER BY m.updated_at DESC
         LIMIT 50`
      )
      .all(this.repoId, ...uniqueNames);

    return rows.map((r) => String(r.id));
  }

  public findMemoriesBy2Hop(
    seedMemoryIds: readonly string[],
    filePaths: readonly string[],
    symbols: readonly string[],
    options?: {
      limit?: number;
      maxHubDegree?: number;
    }
  ): string[] {
    const uniqueSeeds = [...new Set(seedMemoryIds.filter(Boolean))].slice(0, 10);

    const normalizedNames: string[] = [];
    for (const fp of filePaths) {
      const clean = normalizeRelativeFilePath(fp, this.canonicalRoot).toLowerCase();
      if (clean) normalizedNames.push(clean);
    }
    for (const sym of symbols) {
      const clean = sym.trim().toLowerCase();
      if (clean) normalizedNames.push(clean);
    }
    const uniqueNames = [...new Set(normalizedNames)].slice(0, 24);

    if (uniqueSeeds.length === 0 && uniqueNames.length === 0) {
      return [];
    }

    const safeLimit = Math.max(1, Math.min(options?.limit ?? 20, 40));
    const maxHubDegree = Math.max(2, Math.min(options?.maxHubDegree ?? 6, 30));

    const baseBranches: string[] = [];
    const params: Array<string | number> = [];

    if (uniqueSeeds.length > 0) {
      const seedPlaceholders = uniqueSeeds.map(() => "?").join(", ");
      baseBranches.push(
        `SELECT m.id, 0, 1
         FROM memories m
         WHERE m.repo_id = ?
           AND m.id IN (${seedPlaceholders})
           AND ${LIVE_JOIN}`
      );
      params.push(this.repoId, ...uniqueSeeds);
    }

    if (uniqueNames.length > 0) {
      const namePlaceholders = uniqueNames.map(() => "?").join(", ");
      baseBranches.push(
        `SELECT m.id, 0, 0
         FROM entities e
         CROSS JOIN memory_entities me ON me.entity_id = e.id
         CROSS JOIN memories m ON m.id = me.memory_id
         WHERE e.repo_id = ?
           AND e.entity_type IN ('file', 'symbol', 'error_code')
           AND e.normalized_name IN (${namePlaceholders})
           AND m.repo_id = ?
           AND m.status = 'superseded'`
      );
      params.push(this.repoId, ...uniqueNames, this.repoId);
    }

    params.push(maxHubDegree + 1, maxHubDegree);

    let excludeSeedsClause = "";
    if (uniqueSeeds.length > 0) {
      excludeSeedsClause = `AND dedup.memory_id NOT IN (${uniqueSeeds.map(() => "?").join(", ")})`;
      params.push(...uniqueSeeds);
    }

    params.push(this.repoId, safeLimit);

    const rows = this.db
      .prepare(
        `WITH RECURSIVE hop_walk(memory_id, depth, can_bridge_entity) AS (
           ${baseBranches.join("\n           UNION ALL\n           ")}
           UNION ALL
           SELECT me2.memory_id, hw.depth + 1, 0
           FROM hop_walk hw
           CROSS JOIN memory_entities me1 ON me1.memory_id = hw.memory_id
           CROSS JOIN entities ent ON ent.id = me1.entity_id AND ent.entity_type != 'topic'
           CROSS JOIN memory_entities me2 ON me2.entity_id = me1.entity_id AND me2.memory_id != hw.memory_id
           WHERE hw.depth < 1
             AND hw.can_bridge_entity = 1
             AND (SELECT COUNT(*) FROM (SELECT 1 FROM memory_entities hub WHERE hub.entity_id = me1.entity_id LIMIT ?)) <= ?
           UNION ALL
           SELECT edge.source_id, hw.depth + 1, 0
           FROM hop_walk hw
           CROSS JOIN memory_edges edge ON edge.target_id = hw.memory_id
           WHERE hw.depth < 2
             AND edge.edge_type IN ('SUPERSEDES', 'CONFLICTS_WITH')
           UNION ALL
           SELECT edge.target_id, hw.depth + 1, 0
           FROM hop_walk hw
           CROSS JOIN memory_edges edge ON edge.source_id = hw.memory_id
           WHERE hw.depth < 2
             AND edge.edge_type = 'CONFLICTS_WITH'
         )
         SELECT m.id
         FROM (
           SELECT memory_id, MIN(depth) AS min_depth
           FROM hop_walk
           WHERE depth >= 1
           GROUP BY memory_id
           LIMIT 96
         ) dedup
         CROSS JOIN memories m ON m.id = dedup.memory_id
         WHERE 1 = 1
           ${excludeSeedsClause}
           AND m.repo_id = ?
           AND ${LIVE_JOIN}
         ORDER BY dedup.min_depth ASC, m.updated_at DESC
         LIMIT ?`
      )
      .all(...params);

    return rows.map((r) => String(r.id));
  }

  public transitionStatuses(
    ids: readonly string[],
    newStatus: MemoryStatus,
    options?: {
      supersededBy?: string | null;
      clearConflictFlag?: boolean;
      reason?: string;
    }
  ): number {
    if (ids.length === 0) return 0;
    let changed = 0;
    const now = new Date().toISOString();
    this.runInTransaction(() => {
      changed = this.transitionStatusesInternal(ids, newStatus, {
        supersededBy: options?.supersededBy,
        clearConflictFlag: options?.clearConflictFlag,
        reason: options?.reason,
        timestamp: now,
      });
    });
    return changed;
  }

  public resolveConflictAtomic(
    input: ResolveConflictInput,
    merge?: Pick<PersistMemoryInput, "id" | "candidate" | "vector">
  ): ResolveConflictResult {
    return this.runInTransaction(() => {
      const now = new Date().toISOString();
      const { winningId, losingIds, resolution } = input;
      if (resolution === "keep_winner" && (!winningId || losingIds.includes(winningId))) {
        throw new Error("winning_id is required and must differ from losing_ids.");
      }
      const ids = [...new Set([...losingIds, ...(winningId ? [winningId] : [])])];
      const records = this.requireActive(ids);
      let winner = resolution === "keep_winner" ? winningId! : null;
      if (resolution === "merge") {
        if (!merge) throw new Error("Missing merge candidate.");
        this.archiveExpiredMemories(now, false);
        const { normalizedContent, contentHash } = merge.candidate;
        const existing = this.findByContentHash(contentHash)
          ?? records.find((r) => r.content.toLowerCase() === normalizedContent.toLowerCase())
          ?? this.findByContentHashAcrossTiers(normalizedContent);
        winner = existing?.id ?? this.persistAtomic({
          ...merge, supersedeIds: [], conflictWithIds: [],
        }).id;
      }

      const archivedIds = ids.filter((id) => id !== winner);
      const reason = input.reason ?? ("Conflict resolution: " + resolution);
      let resolvedCount = this.transitionStatusesInternal(
        archivedIds, winner ? "superseded" : "invalidated",
        { supersededBy: winner, clearConflictFlag: true, reason, timestamp: now }
      );
      if (resolvedCount !== archivedIds.length) throw new Error("Incomplete conflict resolution.");
      if (winner) {
        const result = this.db.prepare(`UPDATE memories SET conflict_flagged = 0, updated_at = ?
          WHERE repo_id = ? AND id = ? AND status = 'active' AND conflict_flagged = 1`)
          .run(now, this.repoId, winner);
        resolvedCount += Number(result.changes);
        this.insertAudit(winner, result.changes ? "CONFLICT_CLEARED" : "WINNER_CONFIRMED",
          "active", "active", null, reason, now);
        for (const id of archivedIds) this.insertEdge(winner, id, "SUPERSEDES", now);
      }
      return { repoId: this.repoId, resolvedCount, activeId: winner, archivedIds, auditTimestamp: now };
    });
  }

  private findByContentHashAcrossTiers(content: string): MemoryRecord | null {
    for (const tier of ["semantic", "procedural", "working", "episodic"] as const) {
      const existing = this.findByContentHash(memoryContentHash(tier, content));
      if (existing) return existing;
    }
    return null;
  }

  public listPendingEmbeddings(limit: number): MemoryRecord[] {
    if (!this.vectorsUsable()) return [];
    const safeLimit = Math.max(1, Math.min(limit, 100));
    const rows = this.db
      .prepare(
        `SELECT * FROM memories
         WHERE repo_id = ? AND ${LIVE} AND embedding_status = 'pending'
         ORDER BY updated_at DESC
         LIMIT ?`
      )
      .all(this.repoId, safeLimit);
    return rows.map(mapRowToRecord);
  }

  public updateEmbedding(memoryId: string, vector: Float32Array): boolean {
    if (!this.vectorsUsable()) return false;
    const norm = normalizeL2(vector);
    const bytes = float32ToBytes(norm);
    return this.runInTransaction(() => {
      const result = this.db
        .prepare(
          `UPDATE memories
           SET embedding_status = 'ready', embedding_blob = ?
           WHERE repo_id = ? AND id = ? AND ${LIVE} AND embedding_status = 'pending'`
        )
        .run(bytes, this.repoId, memoryId);
      if (!result.changes) return false;

      if (this.sqliteVecEnabled) {
        this.db.prepare("DELETE FROM memories_vec WHERE memory_id = ?").run(memoryId);
        this.db
          .prepare("INSERT INTO memories_vec (memory_id, embedding) VALUES (?, ?)")
          .run(memoryId, bytes);
      }
      return true;
    });
  }

  public pruneMetadata(aggressive: boolean, dryRun: boolean) {
    const prune = () => {
      // Select targets only after acquiring the writer lock, including access_count checks.
      const now = Date.now();
      const cutoff = new Date(now - 14 * 86_400_000).toISOString();
      return {
        expiredArchived: this.archiveExpiredMemories(new Date(now).toISOString(), dryRun),
        duplicatesMerged: this.deduplicateActiveMemories(dryRun),
        decayedArchived: aggressive ? this.archiveDecayedEpisodicMemories(cutoff, 1, dryRun) : 0,
      };
    };
    return dryRun ? prune() : this.runInTransaction(prune);
  }

  public archiveExpiredMemories(nowIso: string, dryRun: boolean): number {
    const rows = this.db
      .prepare(
        `SELECT id FROM memories
         WHERE repo_id = ? AND status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?`
      )
      .all(this.repoId, nowIso);

    if (dryRun || rows.length === 0) return rows.length;
    return this.transitionStatuses(
      rows.map((r) => String(r.id)),
      "archived",
      { clearConflictFlag: true, reason: "TTL expired" }
    );
  }

  public deduplicateActiveMemories(dryRun: boolean): number {
    const dupGroups = this.db
      .prepare(
        `SELECT content_hash, COUNT(*) AS cnt
         FROM memories
         WHERE repo_id = ? AND ${LIVE}
         GROUP BY content_hash
         HAVING cnt > 1`
      )
      .all(this.repoId);

    if (dupGroups.length === 0) return 0;

    const idsToArchive: string[] = [];
    for (const grp of dupGroups) {
      const members = this.db
        .prepare(
          `SELECT id FROM memories
           WHERE repo_id = ? AND ${LIVE} AND content_hash = ?
           ORDER BY CASE source_authority WHEN 'user_explicit' THEN 3 WHEN 'verified_code' THEN 2 ELSE 1 END DESC,
                    updated_at DESC, access_count DESC, id ASC`
        )
        .all(this.repoId, String(grp.content_hash));
      for (let i = 1; i < members.length; i++) {
        idsToArchive.push(String(members[i]!.id));
      }
    }

    if (dryRun || idsToArchive.length === 0) return idsToArchive.length;
    return this.transitionStatuses(idsToArchive, "archived", {
      clearConflictFlag: true,
      reason: "Exact content_hash duplicate merged",
    });
  }

  public archiveDecayedEpisodicMemories(
    cutoffIso: string,
    maxAccessCount: number,
    dryRun: boolean
  ): number {
    const rows = this.db
      .prepare(
        `SELECT id FROM memories
         WHERE repo_id = ?
           AND ${LIVE}
           AND tier = 'episodic'
           AND updated_at <= ?
           AND access_count <= ?`
      )
      .all(this.repoId, cutoffIso, maxAccessCount);

    if (dryRun || rows.length === 0) return rows.length;
    return this.transitionStatuses(
      rows.map((r) => String(r.id)),
      "archived",
      { clearConflictFlag: true, reason: "Episodic decay pruning" }
    );
  }

  public findEpisodicConsolidationClusters(minClusterSize = 3): ConsolidationCandidateCluster[] {
    const episodic = this.listMemories({
      statuses: ["active"],
      tiers: ["episodic"],
      limit: 250,
    });

    const buckets = new Map<string, MemoryRecord[]>();
    for (const rec of episodic) {
      const key =
        rec.topicKey?.toLowerCase() ||
        rec.filePaths[0]?.toLowerCase() ||
        rec.tags[0]?.toLowerCase();
      if (!key) continue;
      const list = buckets.get(key) ?? [];
      list.push(rec);
      buckets.set(key, list);
    }

    const clusters: ConsolidationCandidateCluster[] = [];
    for (const [clusterKey, items] of buckets.entries()) {
      if (items.length < minClusterSize) continue;
      const files = [...new Set(items.flatMap((i) => i.filePaths))];
      const totalTokens = items.reduce((acc, i) => acc + i.tokenCount, 0);
      const previewLines = items
        .slice(0, 6)
        .map((i) => `- [${i.updatedAt.slice(0, 10)}] ${i.content.slice(0, 160)}`);
      const combinedPreview = previewLines.join("\n");
      const summaryTokens = estimateTokens(combinedPreview);

      clusters.push({
        clusterKey,
        episodicIds: items.map((i) => i.id),
        filePaths: files,
        combinedPreview,
        estimatedSavedTokens: Math.max(0, totalTokens - Math.min(totalTokens, summaryTokens)),
      });
    }

    clusters.sort((a, b) => b.episodicIds.length - a.episodicIds.length);
    return clusters.slice(0, 15);
  }

  public listActiveFilePaths(): string[] {
    const rows = this.db
      .prepare(
        `SELECT file_paths_json
         FROM memories
         WHERE repo_id = ? AND ${LIVE} AND file_paths_json != '[]'
         ORDER BY updated_at DESC, id ASC`
      )
      .all(this.repoId);

    const paths: string[] = [];
    for (const row of rows) {
      for (const fp of safeParseStringArray(String(row.file_paths_json ?? "[]"))) {
        paths.push(fp);
      }
    }
    return paths;
  }

  public exportSnapshot(
    identity: Pick<ResolvedRepoIdentity, "displayName" | "canonicalRoot">
  ): RepositoryExportSnapshot {
    const { schemaVersion } = this.getSchemaInfo();

    const meta: Record<string, string> = {};
    const hasMetaTable = Boolean(
      this.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'rex_meta'")
        .get()
    );
    if (hasMetaTable) {
      const metaRows = this.db.prepare("SELECT key, value FROM rex_meta ORDER BY key ASC").all();
      for (const r of metaRows) {
        meta[String(r.key)] = String(r.value);
      }
    } else {
      const idx = this.getEmbeddingIndexState();
      meta.embedding_model_id = idx.indexModel;
      meta.embedding_dims = String(idx.indexDimensions);
      meta.embedding_schema_version = String(EMBEDDING_SCHEMA_VERSION);
    }

    const memoryRows = this.db
      .prepare(
        `SELECT * FROM memories
         WHERE repo_id = ?
         ORDER BY created_at ASC, id ASC`
      )
      .all(this.repoId);
    const memories = memoryRows.map(mapRowToRecord);

    const entityRows = this.db
      .prepare(
        `SELECT id, repo_id, entity_type, normalized_name
         FROM entities
         WHERE repo_id = ?
         ORDER BY id ASC`
      )
      .all(this.repoId);
    const entities: ExportedEntityRecord[] = entityRows.map((r) => ({
      id: String(r.id),
      repoId: String(r.repo_id),
      entityType: String(r.entity_type) as EntityType,
      normalizedName: String(r.normalized_name),
    }));

    const hasProvenanceCol = this.hasMemoryEntityProvenanceColumn();
    const memEntityRows = this.db
      .prepare(
        hasProvenanceCol
          ? `SELECT me.memory_id, me.entity_id, e.entity_type, e.normalized_name, me.relation_type, me.provenance
             FROM memory_entities me
             JOIN memories m ON m.id = me.memory_id
             JOIN entities e ON e.id = me.entity_id
             WHERE m.repo_id = ?
             ORDER BY me.memory_id ASC, me.entity_id ASC, me.relation_type ASC`
          : `SELECT me.memory_id, me.entity_id, e.entity_type, e.normalized_name, me.relation_type, 'unknown' AS provenance
             FROM memory_entities me
             JOIN memories m ON m.id = me.memory_id
             JOIN entities e ON e.id = me.entity_id
             WHERE m.repo_id = ?
             ORDER BY me.memory_id ASC, me.entity_id ASC, me.relation_type ASC`
      )
      .all(this.repoId);
    const memoryEntities: ExportedMemoryEntityRecord[] = memEntityRows.map((r) => ({
      memoryId: String(r.memory_id),
      entityId: String(r.entity_id),
      entityType: String(r.entity_type) as EntityType,
      normalizedName: String(r.normalized_name),
      relationType: String(r.relation_type),
      provenance: parseLinkProvenance(r.provenance),
    }));

    const edgeRows = this.db
      .prepare(
        `SELECT me.source_id, me.target_id, me.edge_type, me.created_at
         FROM memory_edges me
         WHERE EXISTS (SELECT 1 FROM memories m WHERE m.id = me.source_id AND m.repo_id = ?)
            OR EXISTS (SELECT 1 FROM memories m WHERE m.id = me.target_id AND m.repo_id = ?)
         ORDER BY me.source_id ASC, me.target_id ASC, me.edge_type ASC`
      )
      .all(this.repoId, this.repoId);
    const edges: ExportedMemoryEdgeRecord[] = edgeRows.map((r) => ({
      sourceId: String(r.source_id),
      targetId: String(r.target_id),
      edgeType: String(r.edge_type) as MemoryEdgeType,
      createdAt: String(r.created_at),
    }));

    const auditRows = this.db
      .prepare(
        `SELECT a.id, a.memory_id, a.action, a.old_status, a.new_status, a.related_id, a.reason, a.created_at
         FROM memory_audit_log a
         JOIN memories m ON m.id = a.memory_id
         WHERE m.repo_id = ?
         ORDER BY a.id ASC`
      )
      .all(this.repoId);
    const audits: ExportedAuditRecord[] = auditRows.map((r) => ({
      id: Number(r.id),
      memoryId: String(r.memory_id),
      action: String(r.action),
      oldStatus: r.old_status !== null && r.old_status !== undefined ? String(r.old_status) : null,
      newStatus: r.new_status !== null && r.new_status !== undefined ? String(r.new_status) : null,
      relatedId: r.related_id !== null && r.related_id !== undefined ? String(r.related_id) : null,
      reason: r.reason !== null && r.reason !== undefined ? String(r.reason) : null,
      createdAt: String(r.created_at),
    }));

    return {
      repoId: this.repoId,
      canonicalRoot: identity.canonicalRoot,
      displayName: identity.displayName,
      schemaVersion,
      meta,
      counts: {
        memories: memories.length,
        entities: entities.length,
        memoryEntities: memoryEntities.length,
        edges: edges.length,
        audits: audits.length,
      },
      memories,
      entities,
      memoryEntities,
      edges,
      audits,
    };
  }

  public importSnapshot(
    bundle: ParsedImportBundle,
    options: { mode: ImportMode }
  ): { imported: number; skipped: number } {
    if (options.mode === "replace") {
      const existingCount = Number(
        this.db.prepare("SELECT COUNT(*) AS n FROM memories WHERE repo_id = ?").get(this.repoId)?.n ?? 0
      );
      if (existingCount > 0) {
        createPreReplaceBackup({
          db: this.db,
          dbPath: this.dbPath,
          sqliteVecEnabled: this.sqliteVecEnabled,
          maxBackups: this.maxBackups,
        });
      }
    }

    let imported = 0;
    let skipped = 0;

    this.runInTransaction(() => {
      if (options.mode === "replace") {
        if (this.sqliteVecEnabled) {
          const existingIds = this.db
            .prepare("SELECT id FROM memories WHERE repo_id = ?")
            .all(this.repoId);
          const delVec = this.db.prepare("DELETE FROM memories_vec WHERE memory_id = ?");
          for (const row of existingIds) {
            delVec.run(String(row.id));
          }
        }
        this.db
          .prepare(
            "DELETE FROM memories_fts WHERE memory_id IN (SELECT id FROM memories WHERE repo_id = ?)"
          )
          .run(this.repoId);
        this.db
          .prepare(
            `DELETE FROM memory_edges
             WHERE source_id IN (SELECT id FROM memories WHERE repo_id = ?)
                OR target_id IN (SELECT id FROM memories WHERE repo_id = ?)`
          )
          .run(this.repoId, this.repoId);
        this.db
          .prepare(
            "DELETE FROM memory_entities WHERE memory_id IN (SELECT id FROM memories WHERE repo_id = ?)"
          )
          .run(this.repoId);
        this.db.prepare("DELETE FROM entities WHERE repo_id = ?").run(this.repoId);
        this.db
          .prepare(
            "DELETE FROM memory_audit_log WHERE memory_id IN (SELECT id FROM memories WHERE repo_id = ?)"
          )
          .run(this.repoId);
        this.db.prepare("DELETE FROM memories WHERE repo_id = ?").run(this.repoId);
      }

      const activeHashWinner = new Map<string, string>();
      const existingActiveRows = this.db
        .prepare("SELECT id, content_hash FROM memories WHERE repo_id = ? AND status = 'active'")
        .all(this.repoId);
      for (const r of existingActiveRows) {
        activeHashWinner.set(String(r.content_hash), String(r.id));
      }

      const existingIdStmt = this.db.prepare(
        "SELECT id FROM memories WHERE repo_id = ? AND id = ?"
      );
      const insertMemStmt = this.db.prepare(
        `INSERT INTO memories (
          id, repo_id, session_id, tier, status, topic_key, content, content_hash,
          token_count, source_authority, validity_score, conflict_flagged, superseded_by,
          file_paths_json, symbols_json, tags_json, embedding_status, embedding_blob,
          access_count, created_at, updated_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
      );
      const insertFtsStmt = this.db.prepare(
        `INSERT INTO memories_fts (
          memory_id, topic_key, symbols_text, file_paths_text, tags_text, content
        ) VALUES (?, ?, ?, ?, ?, ?)`
      );

      const idRemap = new Map<string, string>();
      const newlyInsertedIds = new Set<string>();

      for (const mem of bundle.memories) {
        const byId = existingIdStmt.get(this.repoId, mem.id);
        if (byId) {
          skipped++;
          idRemap.set(mem.id, mem.id);
          continue;
        }

        if (mem.status === "active") {
          const dupActiveId = activeHashWinner.get(mem.contentHash);
          if (dupActiveId) {
            skipped++;
            idRemap.set(mem.id, dupActiveId);
            continue;
          }
        }

        const embStatus: EmbeddingStatus =
          mem.embeddingStatus === "skipped" ? "skipped" : "pending";

        insertMemStmt.run(
          mem.id,
          this.repoId,
          mem.sessionId,
          mem.tier,
          mem.status,
          mem.topicKey,
          mem.content,
          mem.contentHash,
          mem.tokenCount,
          mem.sourceAuthority,
          mem.validityScore,
          mem.conflictFlagged ? 1 : 0,
          mem.supersededBy,
          JSON.stringify(mem.filePaths),
          JSON.stringify(mem.symbols),
          JSON.stringify(mem.tags),
          embStatus,
          mem.accessCount,
          mem.createdAt,
          mem.updatedAt,
          mem.expiresAt
        );

        insertFtsStmt.run(
          mem.id,
          mem.topicKey ?? "",
          mem.symbols.join(" "),
          mem.filePaths.join(" "),
          mem.tags.join(" "),
          mem.content
        );

        if (mem.status === "active") {
          activeHashWinner.set(mem.contentHash, mem.id);
        }
        idRemap.set(mem.id, mem.id);
        newlyInsertedIds.add(mem.id);
        imported++;
      }

      const explicitLinksByMem = new Map<string, ExportedMemoryEntityRecord[]>();
      for (const link of bundle.memoryEntities) {
        if (!newlyInsertedIds.has(link.memoryId)) continue;
        const list = explicitLinksByMem.get(link.memoryId) ?? [];
        list.push(link);
        explicitLinksByMem.set(link.memoryId, list);
      }

      for (const mem of bundle.memories) {
        if (!newlyInsertedIds.has(mem.id)) continue;
        const links = explicitLinksByMem.get(mem.id) ?? deriveFallbackEntityLinks(mem);
        for (const link of links) {
          const entityId = this.upsertEntity(link.entityType, link.normalizedName.toLowerCase());
          this.insertMemoryEntity(mem.id, entityId, link.relationType, link.provenance ?? "unknown");
        }
      }

      for (const edge of bundle.edges) {
        const src = idRemap.get(edge.sourceId) ?? edge.sourceId;
        const tgt = idRemap.get(edge.targetId) ?? edge.targetId;
        if (src === tgt) continue;
        if (existingIdStmt.get(this.repoId, src) && existingIdStmt.get(this.repoId, tgt)) {
          this.insertEdge(src, tgt, edge.edgeType, edge.createdAt);
        }
      }

      const hasExportedAuditsFor = new Set<string>();
      for (const audit of bundle.audits) {
        if (!newlyInsertedIds.has(audit.memoryId)) continue;
        hasExportedAuditsFor.add(audit.memoryId);
        const rel = audit.relatedId ? (idRemap.get(audit.relatedId) ?? audit.relatedId) : null;
        this.insertAudit(
          audit.memoryId,
          audit.action,
          audit.oldStatus,
          audit.newStatus,
          rel,
          audit.reason,
          audit.createdAt
        );
      }

      const importNow = new Date().toISOString();
      for (const mem of bundle.memories) {
        if (!newlyInsertedIds.has(mem.id) || hasExportedAuditsFor.has(mem.id)) continue;
        this.insertAudit(
          mem.id,
          "IMPORTED",
          null,
          mem.status,
          null,
          `Imported via ${options.mode}`,
          importNow
        );
      }
    });

    return { imported, skipped };
  }

  public checkIntegrity(): IntegrityReport {
    let sqliteIntegrity: IntegrityReport["sqliteIntegrity"];
    try {
      const rows = this.db.prepare("PRAGMA integrity_check(20)").all();
      const messages = rows
        .map((r) => {
          const firstVal = Object.values(r)[0];
          return firstVal !== undefined && firstVal !== null ? String(firstVal) : "";
        })
        .filter((m) => m.length > 0);
      const ok = messages.length === 1 && messages[0]!.toLowerCase() === "ok";
      sqliteIntegrity = {
        ok,
        messages: messages.length > 0 ? messages : ["unknown"],
      };
    } catch (err) {
      sqliteIntegrity = {
        ok: false,
        messages: [err instanceof Error ? err.message : String(err)],
      };
    }

    let foreignKeys: IntegrityReport["foreignKeys"] = { ok: true, violations: 0 };
    try {
      const fkRows = this.db.prepare("PRAGMA foreign_key_check").all();
      foreignKeys = {
        ok: fkRows.length === 0,
        violations: fkRows.length,
      };
    } catch (err) {
      logger.debug("PRAGMA foreign_key_check failed during checkIntegrity", err);
      foreignKeys = { ok: false, violations: 1 };
    }

    let orphanMemoryEntities = 0;
    let orphanMemoryEdges = 0;
    let orphanSupersededBy = 0;
    try {
      orphanMemoryEntities = Number(
        this.db
          .prepare(
            `SELECT COUNT(*) AS n
             FROM memory_entities me
             WHERE NOT EXISTS (SELECT 1 FROM memories m WHERE m.id = me.memory_id)
                OR NOT EXISTS (SELECT 1 FROM entities e WHERE e.id = me.entity_id)`
          )
          .get()?.n ?? 0
      );
      orphanMemoryEdges = Number(
        this.db
          .prepare(
            `SELECT COUNT(*) AS n
             FROM memory_edges ed
             WHERE NOT EXISTS (SELECT 1 FROM memories m WHERE m.id = ed.source_id)
                OR NOT EXISTS (SELECT 1 FROM memories m WHERE m.id = ed.target_id)`
          )
          .get()?.n ?? 0
      );
      orphanSupersededBy = Number(
        this.db
          .prepare(
            `SELECT COUNT(*) AS n
             FROM memories m
             WHERE m.repo_id = ?
               AND m.superseded_by IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM memories target WHERE target.id = m.superseded_by)`
          )
          .get(this.repoId)?.n ?? 0
      );
    } catch (err) {
      logger.debug("Orphan scan encountered SQLite error during checkIntegrity", err);
      sqliteIntegrity = {
        ok: false,
        messages: sqliteIntegrity.ok
          ? [err instanceof Error ? err.message : String(err)]
          : sqliteIntegrity.messages,
      };
    }

    let ftsIndex: IntegrityReport["ftsIndex"];
    try {
      const ftsPresent = Boolean(
        this.db
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memories_fts'")
          .get()
      );
      if (!ftsPresent) {
        ftsIndex = {
          ok: false,
          tablePresent: false,
          missingRows: 0,
          orphanRows: 0,
          contentMismatches: 0,
        };
      } else {
        if (!this.readOnly) {
          this.db.prepare("INSERT INTO memories_fts(memories_fts) VALUES('integrity-check')").run();
        }
        // FTS5 memory_id is UNINDEXED. Scan each table once, preserving row
        // multiplicity for orphan/mismatch counts and repo scope for missing IDs.
        const memories = new Map<string, { content: unknown; inRepo: boolean; found: boolean }>();
        for (const row of this.db.prepare("SELECT id, repo_id, content FROM memories").iterate()) {
          memories.set(String(row.id), { content: row.content, inRepo: row.repo_id === this.repoId, found: false });
        }
        let orphanRows = 0;
        let contentMismatches = 0;
        for (const row of this.db.prepare("SELECT memory_id, content FROM memories_fts").iterate()) {
          const memory = row.memory_id == null ? undefined : memories.get(String(row.memory_id));
          if (!memory) {
            orphanRows++;
          } else if (memory.inRepo) {
            memory.found = true;
            if (row.content != null && row.content !== memory.content) contentMismatches++;
          }
        }
        let missingRows = 0;
        for (const memory of memories.values()) {
          if (memory.inRepo && !memory.found) missingRows++;
        }

        // Read-only inverted-index block probe across sample documents
        const sampleDocs = this.db
          .prepare("SELECT content FROM memories_fts LIMIT 20")
          .all();
        const probeStmt = this.db.prepare(
          "SELECT COUNT(*) AS n FROM memories_fts WHERE memories_fts MATCH ?"
        );
        for (const doc of sampleDocs) {
          const token = String(doc.content ?? "").match(/[\p{L}\p{N}]{3,}/u)?.[0];
          if (token) {
            probeStmt.get(`"${token}"*`);
          }
        }

        ftsIndex = {
          ok: missingRows === 0 && orphanRows === 0 && contentMismatches === 0,
          tablePresent: true,
          missingRows,
          orphanRows,
          contentMismatches,
        };
      }
    } catch (err) {
      ftsIndex = {
        ok: false,
        tablePresent: true,
        missingRows: 0,
        orphanRows: 0,
        contentMismatches: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const orphans = {
      memoryEntities: orphanMemoryEntities,
      memoryEdges: orphanMemoryEdges,
      supersededBy: orphanSupersededBy,
    };

    const ok =
      sqliteIntegrity.ok &&
      foreignKeys.ok &&
      ftsIndex.ok &&
      orphans.memoryEntities === 0 &&
      orphans.memoryEdges === 0 &&
      orphans.supersededBy === 0;

    return {
      ok,
      sqliteIntegrity,
      foreignKeys,
      ftsIndex,
      orphans,
    };
  }

  public getDiagnosticSummary(): DiagnosticStorageSummary {
    const latestRow = this.db
      .prepare("SELECT MAX(updated_at) AS latest FROM memories WHERE repo_id = ?")
      .get(this.repoId);
    const latestUpdatedAt =
      latestRow?.latest !== null && latestRow?.latest !== undefined
        ? String(latestRow.latest)
        : null;

    const entityCountsByType: Record<EntityType, number> = {
      file: 0,
      symbol: 0,
      error_code: 0,
      topic: 0,
    };
    const entRows = this.db
      .prepare(
        `SELECT entity_type, COUNT(*) AS cnt
         FROM entities
         WHERE repo_id = ?
         GROUP BY entity_type`
      )
      .all(this.repoId);
    for (const r of entRows) {
      const et = String(r.entity_type);
      if (et === "file" || et === "symbol" || et === "error_code" || et === "topic") {
        entityCountsByType[et] = Number(r.cnt);
      }
    }

    const provenanceCounts: Record<LinkProvenance, number> = {
      explicit: 0,
      extracted: 0,
      heuristic: 0,
      unknown: 0,
    };
    const hasProvenanceCol = this.db
      .prepare("PRAGMA table_info(memory_entities)")
      .all()
      .some((col) => String(col.name) === "provenance");
    if (hasProvenanceCol) {
      const provRows = this.db
        .prepare(
          `SELECT me.provenance AS prov, COUNT(*) AS cnt
           FROM memory_entities me
           JOIN memories m ON m.id = me.memory_id
           WHERE m.repo_id = ?
           GROUP BY me.provenance`
        )
        .all(this.repoId);
      for (const r of provRows) {
        const prov = String(r.prov);
        if (prov === "explicit" || prov === "extracted" || prov === "heuristic" || prov === "unknown") {
          provenanceCounts[prov] = Number(r.cnt);
        } else {
          provenanceCounts.unknown += Number(r.cnt);
        }
      }
    } else {
      const totalLinksRow = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM memory_entities me
           JOIN memories m ON m.id = me.memory_id
           WHERE m.repo_id = ?`
        )
        .get(this.repoId);
      provenanceCounts.unknown = Number(totalLinksRow?.cnt ?? 0);
    }

    const moduleMap = new Map<string, { count: number; tiers: Set<MemoryTier> }>();
    const activeFileRows = this.db
      .prepare(
        `SELECT tier, file_paths_json
         FROM memories
         WHERE repo_id = ? AND ${LIVE} AND file_paths_json != '[]'
         ORDER BY id ASC`
      )
      .all(this.repoId);
    for (const row of activeFileRows) {
      const tier = parseMemoryTier(row.tier);
      const uniqueFiles = new Set(safeParseStringArray(String(row.file_paths_json ?? "[]")));
      for (const fp of uniqueFiles) {
        const entry = moduleMap.get(fp) ?? { count: 0, tiers: new Set<MemoryTier>() };
        entry.count++;
        entry.tiers.add(tier);
        moduleMap.set(fp, entry);
      }
    }
    const hotModules: HotModuleEntry[] = [...moduleMap.entries()]
      .map(([filePath, info]) => ({
        filePath,
        activeMemoryCount: info.count,
        tiers: [...info.tiers].sort(),
      }))
      .sort((a, b) => b.activeMemoryCount - a.activeMemoryCount || a.filePath.localeCompare(b.filePath))
      .slice(0, 15);

    const conflictRows = this.db
      .prepare(
        `SELECT id, tier, topic_key, source_authority, updated_at, content
         FROM memories
         WHERE repo_id = ? AND ${LIVE} AND conflict_flagged = 1
         ORDER BY updated_at DESC, id ASC
         LIMIT 20`
      )
      .all(this.repoId);
    const conflictEdgeStmt = this.db.prepare(
      `SELECT source_id, target_id
       FROM memory_edges
       WHERE edge_type = 'CONFLICTS_WITH' AND (source_id = ? OR target_id = ?)`
    );
    const unresolvedConflicts: UnresolvedConflictDiagnostic[] = conflictRows.map((r) => {
      const id = String(r.id);
      const related = new Set<string>();
      for (const er of conflictEdgeStmt.all(id, id)) {
        const src = String(er.source_id);
        const tgt = String(er.target_id);
        if (src !== id) related.add(src);
        if (tgt !== id) related.add(tgt);
      }
      return {
        id,
        tier: parseMemoryTier(r.tier),
        topicKey: r.topic_key !== null && r.topic_key !== undefined ? String(r.topic_key) : null,
        sourceAuthority: parseSourceAuthority(r.source_authority),
        updatedAt: String(r.updated_at),
        relatedIds: [...related].sort(),
        preview: String(r.content ?? "").replace(/\s+/g, " ").trim().slice(0, 140),
      };
    });

    const unreadRows = this.db
      .prepare(
        `SELECT id, tier, topic_key, updated_at, token_count, content
         FROM memories
         WHERE repo_id = ? AND ${LIVE} AND access_count = 0
         ORDER BY updated_at ASC, id ASC
         LIMIT 15`
      )
      .all(this.repoId);
    const unreadActiveMemories: UnreadMemoryDiagnostic[] = unreadRows.map((r) => ({
      id: String(r.id),
      tier: parseMemoryTier(r.tier),
      topicKey: r.topic_key !== null && r.topic_key !== undefined ? String(r.topic_key) : null,
      updatedAt: String(r.updated_at),
      tokenCount: Number(r.token_count ?? 0),
      preview: String(r.content ?? "").replace(/\s+/g, " ").trim().slice(0, 140),
    }));

    const childrenByParent = new Map<string, Set<string>>();
    const addLink = (parentId: string, childId: string): void => {
      if (parentId === childId) return;
      const set = childrenByParent.get(parentId) ?? new Set<string>();
      set.add(childId);
      childrenByParent.set(parentId, set);
    };

    const supByRows = this.db
      .prepare(
        `SELECT id, superseded_by
         FROM memories
         WHERE repo_id = ? AND superseded_by IS NOT NULL`
      )
      .all(this.repoId);
    for (const r of supByRows) {
      addLink(String(r.superseded_by), String(r.id));
    }

    const supEdgeRows = this.db
      .prepare(
        `SELECT e.source_id, e.target_id
         FROM memory_edges e
         JOIN memories m ON m.id = e.source_id
         WHERE m.repo_id = ? AND e.edge_type = 'SUPERSEDES'`
      )
      .all(this.repoId);
    for (const r of supEdgeRows) {
      addLink(String(r.source_id), String(r.target_id));
    }

    const supersedeChains: SupersedeChainDiagnostic[] = [];
    if (childrenByParent.size > 0) {
      const rootIds = [...childrenByParent.keys()].sort();
      const activeRoots: Array<{
        id: string;
        topicKey: string | null;
        tier: MemoryTier;
        updatedAt: string;
      }> = [];
      for (let offset = 0; offset < rootIds.length; offset += 200) {
        const chunk = rootIds.slice(offset, offset + 200);
        const placeholders = chunk.map(() => "?").join(", ");
        const rows = this.db
          .prepare(
            `SELECT id, topic_key, tier, updated_at
             FROM memories
             WHERE repo_id = ? AND ${LIVE} AND id IN (${placeholders})`
          )
          .all(this.repoId, ...chunk);
        for (const r of rows) {
          activeRoots.push({
            id: String(r.id),
            topicKey: r.topic_key !== null && r.topic_key !== undefined ? String(r.topic_key) : null,
            tier: parseMemoryTier(r.tier),
            updatedAt: String(r.updated_at),
          });
        }
      }

      activeRoots.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
      for (const root of activeRoots.slice(0, 15)) {
        const visited = new Set<string>();
        const queue: Array<{ id: string; depth: number }> = [{ id: root.id, depth: 0 }];
        while (queue.length > 0) {
          const current = queue.shift()!;
          if (current.depth >= 10) continue;
          const nextIds = childrenByParent.get(current.id);
          if (!nextIds) continue;
          for (const childId of nextIds) {
            if (childId === root.id || visited.has(childId)) continue;
            visited.add(childId);
            queue.push({ id: childId, depth: current.depth + 1 });
          }
        }
        if (visited.size > 0) {
          supersedeChains.push({
            activeId: root.id,
            topicKey: root.topicKey,
            tier: root.tier,
            supersededIds: [...visited].sort(),
            updatedAt: root.updatedAt,
          });
        }
      }
    }

    return {
      latestUpdatedAt,
      entityCountsByType,
      provenanceCounts,
      hotModules,
      unresolvedConflicts,
      unreadActiveMemories,
      supersedeChains,
    };
  }

  public getStats(): StorageStatsSnapshot {
    const countsByTier: Record<MemoryTier, number> = {
      working: 0,
      episodic: 0,
      semantic: 0,
      procedural: 0,
    };

    const tierRows = this.db
      .prepare(
        `SELECT tier, COUNT(*) AS cnt
         FROM memories
         WHERE repo_id = ? AND ${LIVE}
         GROUP BY tier`
      )
      .all(this.repoId);

    for (const r of tierRows) {
      const tier = parseMemoryTier(r.tier);
      countsByTier[tier] = Number(r.cnt);
    }

    const statusRows = this.db
      .prepare(
        `SELECT status, COUNT(*) AS cnt
         FROM memories
         WHERE repo_id = ? AND status != 'active'
         GROUP BY status`
      )
      .all(this.repoId);

    let supersededCount = 0;
    let archivedCount = 0;
    for (const r of statusRows) {
      if (String(r.status) === "superseded") supersededCount += Number(r.cnt);
      else archivedCount += Number(r.cnt);
    }

    const pendingRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM memories
         WHERE repo_id = ? AND ${LIVE} AND embedding_status = 'pending'`
      )
      .get(this.repoId);

    const conflictRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM memories
         WHERE repo_id = ? AND ${LIVE} AND conflict_flagged = 1`
      )
      .get(this.repoId);

    let dbSizeBytes = 0;
    try {
      if (fs.existsSync(this.dbPath)) {
        dbSizeBytes = fs.statSync(this.dbPath).size;
      }
    } catch (statErr) {
      logger.debug(`Unable to stat SQLite file '${this.dbPath}'`, statErr);
    }

    return {
      dbPath: this.dbPath,
      dbSizeBytes,
      sqliteVecEnabled: this.sqliteVecEnabled,
      dataVersion: this.getDataVersion(),
      countsByTier,
      supersededCount,
      archivedCount,
      pendingEmbeddingsCount: Number(pendingRow?.cnt ?? 0),
      unresolvedConflictsCount: Number(conflictRow?.cnt ?? 0),
    };
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      if (!this.readOnly) this.db.exec("PRAGMA optimize;");
    } catch (optErr) {
      logger.debug("SQLite PRAGMA optimize skipped on close", optErr);
    }
    this.db.close();
  }

  private readEmbeddingMeta(): { model: string; dims: number } | null {
    // A version 2 database has no rex_meta. Only a read-only adapter can open one without migrating it.
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'rex_meta'").get()) return null;
    const rows = this.db
      .prepare("SELECT key, value FROM rex_meta WHERE key IN ('embedding_model_id', 'embedding_dims')")
      .all();
    const values = new Map(rows.map((r) => [String(r.key), String(r.value)]));
    const model = values.get("embedding_model_id");
    const dims = Number.parseInt(values.get("embedding_dims") ?? "", 10);
    return model && Number.isFinite(dims) ? { model, dims } : null;
  }

  public getEmbeddingIndexState(): EmbeddingIndexState {
    return { ...this.embeddingIndex };
  }

  public listActiveForReindex(): Array<{ id: string; content: string; contentHash: string }> {
    const rows = this.db
      .prepare(
        `SELECT id, content, content_hash FROM memories
         WHERE repo_id = ? AND ${LIVE} AND embedding_status != 'skipped'
         ORDER BY created_at, id`
      )
      .all(this.repoId);
    return rows.map((r) => ({ id: String(r.id), content: String(r.content), contentHash: String(r.content_hash) }));
  }

  public rebuildEmbeddingIndex(
    vectors: ReadonlyMap<string, { contentHash: string; vector: Float32Array }>
  ): { reindexed: number; skipped: number } {
    for (const [id, { vector }] of vectors) {
      if (vector.length !== this.embeddingDims) {
        throw new Error(`Vector for ${id} has ${vector.length} dimensions, expected ${this.embeddingDims}.`);
      }
    }
    let reindexed = 0;
    let skipped = 0;
    this.runInTransaction(() => {
      if (this.sqliteVecEnabled) {
        // DDL on a virtual table is transactional in SQLite, so a failure below restores the old table.
        this.db.exec("DROP TABLE IF EXISTS memories_vec");
        this.db.exec(buildVecTableDdl(this.embeddingDims));
      }
      // Stored vectors came from the previous model. Clear them everywhere, then refill below.
      this.db.prepare("UPDATE memories SET embedding_blob = NULL WHERE repo_id = ? AND embedding_blob IS NOT NULL")
        .run(this.repoId);
      this.db.prepare("UPDATE memories SET embedding_status = 'pending' WHERE repo_id = ? AND status = 'active' AND embedding_status = 'ready'")
        .run(this.repoId);

      const update = this.db.prepare(
        `UPDATE memories SET embedding_status = 'ready', embedding_blob = ?
         WHERE repo_id = ? AND id = ? AND ${LIVE} AND content_hash = ? AND embedding_status = 'pending'`
      );
      const insertVec = this.sqliteVecEnabled
        ? this.db.prepare("INSERT INTO memories_vec (memory_id, embedding) VALUES (?, ?)")
        : null;
      for (const [id, { contentHash, vector }] of vectors) {
        const bytes = float32ToBytes(normalizeL2(vector));
        if (Number(update.run(bytes, this.repoId, id, contentHash).changes) === 0) {
          skipped++;
          continue;
        }
        insertVec?.run(id, bytes);
        reindexed++;
      }

      const upsert = this.db.prepare("INSERT OR REPLACE INTO rex_meta (key, value) VALUES (?, ?)");
      upsert.run("embedding_model_id", this.embeddingModel);
      upsert.run("embedding_dims", String(this.embeddingDims));
      upsert.run("embedding_schema_version", String(EMBEDDING_SCHEMA_VERSION));
    });
    this.evaluateEmbeddingIndex();
    return { reindexed, skipped };
  }

  /** Vectors are read and written only while the configuration matches the stored index. */
  private vectorsUsable(): boolean {
    return this.embeddingIndex.status === "ok";
  }

  /**
   * Compares the configuration with `rex_meta` and with the real `memories_vec` definition.
   * A mismatch never changes stored data: it only turns vector search and vector writes off.
   */
  private evaluateEmbeddingIndex(): void {
    const vecSql = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memories_vec'")
      .get()?.sql;
    const tableDims = parseVecTableDimensions(vecSql === undefined ? null : String(vecSql));
    // Without rex_meta (version 2, read-only only) use what the migration would record:
    // the legacy model and the dimension of the existing vector table.
    const meta = this.readEmbeddingMeta() ?? (this.readOnly
      ? { model: LEGACY_EMBEDDING_MODEL, dims: tableDims ?? LEGACY_EMBEDDING_DIMS }
      : { model: LEGACY_EMBEDDING_MODEL, dims: LEGACY_EMBEDDING_DIMS });
    const indexDimensions = tableDims ?? meta.dims;

    let status: EmbeddingIndexState["status"] = "ok";
    if (indexDimensions !== meta.dims || indexDimensions !== this.embeddingDims) {
      status = "mismatch_dims";
    } else if (meta.model !== this.embeddingModel) {
      status = "mismatch_model";
    }
    this.embeddingIndex = { status, indexDimensions, indexModel: meta.model };

    if (status !== "ok") {
      const key = `${this.dbPath}|${status}|${this.embeddingModel}|${this.embeddingDims}`;
      if (!warnedMismatches.has(key)) {
        warnedMismatches.add(key);
        logger.warn(
          `Embedding index mismatch (${status}) for repo '${this.repoId}': configured model '${this.embeddingModel}' ` +
          `(${this.embeddingDims} dims), index built with '${meta.model}' (${indexDimensions} dims). ` +
          "Vector search and vector writes are disabled; BM25 search keeps working. " +
          "Restore the previous REX_EMBEDDING_MODEL and REX_EMBEDDING_DIMS, or run `rex-memory-mcp --reindex` to rebuild the index with the configured model."
        );
      }
    }
  }

  /**
   * Records which model and dimension built the vector index. Runs inside the 2 -> 3 migration
   * transaction and never overwrites an existing value, so repeating it is harmless.
   * - New database: the current configuration.
   * - v0.1.x database: the legacy model, and the dimension of the existing vector table
   *   (the legacy dimension when there is none).
   */
  private initEmbeddingMeta(preexisting: boolean): void {
    this.db.exec(REX_META_DDL);
    const vecSql = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memories_vec'")
      .get()?.sql;
    const model = preexisting ? LEGACY_EMBEDDING_MODEL : this.embeddingModel;
    const dims = preexisting
      ? parseVecTableDimensions(vecSql === undefined ? null : String(vecSql)) ?? LEGACY_EMBEDDING_DIMS
      : this.embeddingDims;
    const insert = this.db.prepare("INSERT OR IGNORE INTO rex_meta (key, value) VALUES (?, ?)");
    insert.run("embedding_model_id", model);
    insert.run("embedding_dims", String(dims));
    insert.run("embedding_schema_version", String(EMBEDDING_SCHEMA_VERSION));
  }

  private hasMemoryEntityProvenanceColumn(): boolean {
    const exists = this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_entities'")
      .get();
    if (!exists) return false;
    return this.db
      .prepare("PRAGMA table_info(memory_entities)")
      .all()
      .some((col) => String(col.name) === "provenance");
  }

  private detectPendingMigration(): {
    required: boolean;
    currentVersion: number;
    ftsMissing: boolean;
    hasLegacyTokenchars: boolean;
    missingProvenanceColumn: boolean;
  } {
    const versionRow = this.db.prepare("PRAGMA user_version").get();
    const currentVersion = Number(versionRow?.user_version ?? 0);

    const ftsMasterRow = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memories_fts'")
      .get();
    const ftsSql = ftsMasterRow?.sql ? String(ftsMasterRow.sql) : "";
    const ftsMissing = !ftsMasterRow;
    const hasLegacyTokenchars = /tokenchars/i.test(ftsSql);
    const missingProvenanceColumn = !this.hasMemoryEntityProvenanceColumn();
    const required =
      ftsMissing ||
      hasLegacyTokenchars ||
      missingProvenanceColumn ||
      currentVersion < CURRENT_SQLITE_SCHEMA_VERSION;
    return { required, currentVersion, ftsMissing, hasLegacyTokenchars, missingProvenanceColumn };
  }

  private ensureSchemaMigrations(preexisting: boolean): void {
    const { required, currentVersion, ftsMissing, hasLegacyTokenchars, missingProvenanceColumn } =
      this.detectPendingMigration();

    if (!required) {
      return;
    }

    this.runInTransaction(() => {
      if (ftsMissing || hasLegacyTokenchars || currentVersion < 2) {
        const countRow = this.db
          .prepare(`SELECT COUNT(*) AS cnt FROM memories`)
          .get();
        const totalMemories = Number(countRow?.cnt ?? 0);

        this.db.exec(`DROP TABLE IF EXISTS memories_fts;`);
        this.db.exec(MEMORIES_FTS_DDL);

        if (totalMemories > 0) {
          const allRows = this.db
            .prepare(
              `SELECT id, topic_key, symbols_json, file_paths_json, tags_json, content
               FROM memories`
            )
            .iterate();

          const insertFts = this.db.prepare(
            `INSERT INTO memories_fts (
              memory_id, topic_key, symbols_text, file_paths_text, tags_text, content
            ) VALUES (?, ?, ?, ?, ?, ?)`
          );

          for (const r of allRows) {
            const symbolsText = safeParseStringArray(String(r.symbols_json ?? "[]")).join(" ");
            const filesText = safeParseStringArray(String(r.file_paths_json ?? "[]")).join(" ");
            const tagsText = safeParseStringArray(String(r.tags_json ?? "[]")).join(" ");
            insertFts.run(
              String(r.id),
              r.topic_key !== null && r.topic_key !== undefined ? String(r.topic_key) : "",
              symbolsText,
              filesText,
              tagsText,
              String(r.content ?? "")
            );
          }

          logger.info(
            `Rebuilt memories_fts (schema v${CURRENT_SQLITE_SCHEMA_VERSION}) for '${this.repoId}' (${totalMemories} records).`
          );
        }
      }

      if (currentVersion < 3) {
        this.initEmbeddingMeta(preexisting);
      }

      if (missingProvenanceColumn) {
        this.db.exec(
          `ALTER TABLE memory_entities ADD COLUMN provenance TEXT NOT NULL DEFAULT 'unknown' CHECK (provenance IN ('explicit', 'extracted', 'heuristic', 'unknown'));`
        );
      }

      if (currentVersion < CURRENT_SQLITE_SCHEMA_VERSION) {
        this.db.exec(`PRAGMA user_version = ${CURRENT_SQLITE_SCHEMA_VERSION};`);
      }
    });
  }

  private runInTransaction<T>(fn: () => T): T {
    if (this.readOnly) throw new Error("This storage adapter is read-only.");
    // Nested synchronous writes join the outer transaction and propagate errors.
    if (this.writing) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.writing = true;
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch (rbErr) {
        logger.debug("SQLite ROLLBACK failed after transaction error", rbErr);
      }
      throw err;
    } finally {
      this.writing = false;
    }
  }

  private transitionStatusesInternal(
    ids: readonly string[],
    newStatus: MemoryStatus,
    options: {
      supersededBy?: string | null;
      clearConflictFlag?: boolean;
      reason?: string;
      timestamp: string;
    }
  ): number {
    let updated = 0;
    const selectStmt = this.db.prepare(
      `SELECT status FROM memories WHERE repo_id = ? AND id = ?`
    );
    const updateStmt = this.db.prepare(
      `UPDATE memories
       SET status = ?,
           superseded_by = COALESCE(?, superseded_by),
           conflict_flagged = CASE WHEN ? = 1 THEN 0 ELSE conflict_flagged END,
           updated_at = ?
       WHERE repo_id = ? AND id = ?`
    );
    const deleteVecStmt = this.sqliteVecEnabled
      ? this.db.prepare(`DELETE FROM memories_vec WHERE memory_id = ?`)
      : null;

    for (const targetId of ids) {
      const existing = selectStmt.get(this.repoId, targetId);
      if (!existing) continue;

      const result = updateStmt.run(
        newStatus,
        options.supersededBy ?? null,
        options.clearConflictFlag ? 1 : 0,
        options.timestamp,
        this.repoId,
        targetId
      );

      if (newStatus !== "active" && deleteVecStmt) {
        deleteVecStmt.run(targetId);
      }

      this.insertAudit(
        targetId,
        `STATUS_${newStatus.toUpperCase()}`,
        String(existing.status),
        newStatus,
        options.supersededBy ?? null,
        options.reason ?? null,
        options.timestamp
      );
      updated += Number(result.changes);
    }
    return updated;
  }

  private upsertEntity(entityType: EntityType, normalizedName: string): string {
    const existing = this.db
      .prepare(
        `SELECT id FROM entities WHERE repo_id = ? AND entity_type = ? AND normalized_name = ?`
      )
      .get(this.repoId, entityType, normalizedName);

    if (existing?.id) return String(existing.id);

    const id = crypto
      .createHash("sha256")
      .update(`${this.repoId}::${entityType}::${normalizedName}`)
      .digest("hex")
      .slice(0, 20);

    this.db
      .prepare(
        `INSERT OR IGNORE INTO entities (id, repo_id, entity_type, normalized_name)
         VALUES (?, ?, ?, ?)`
      )
      .run(id, this.repoId, entityType, normalizedName);

    return id;
  }

  private insertMemoryEntity(
    memoryId: string,
    entityId: string,
    relationType: string,
    provenance: LinkProvenance = "unknown"
  ): void {
    this.db
      .prepare(
        `INSERT INTO memory_entities (memory_id, entity_id, relation_type, provenance)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(memory_id, entity_id, relation_type) DO UPDATE SET
           provenance = CASE
             WHEN excluded.provenance = 'explicit' OR memory_entities.provenance = 'explicit' THEN 'explicit'
             WHEN excluded.provenance = 'extracted' OR memory_entities.provenance = 'extracted' THEN 'extracted'
             WHEN excluded.provenance = 'heuristic' OR memory_entities.provenance = 'heuristic' THEN 'heuristic'
             ELSE 'unknown'
           END`
      )
      .run(memoryId, entityId, relationType, provenance);
  }

  private insertEdge(
    sourceId: string,
    targetId: string,
    edgeType: MemoryEdgeType,
    createdAt: string
  ): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO memory_edges (source_id, target_id, edge_type, created_at)
         VALUES (?, ?, ?, ?)`
      )
      .run(sourceId, targetId, edgeType, createdAt);
  }

  private insertAudit(
    memoryId: string,
    action: string,
    oldStatus: string | null,
    newStatus: string | null,
    relatedId: string | null,
    reason: string | null,
    createdAt: string
  ): void {
    this.db
      .prepare(
        `INSERT INTO memory_audit_log (
          memory_id, action, old_status, new_status, related_id, reason, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(memoryId, action, oldStatus, newStatus, relatedId, reason, createdAt);
  }
}

function parseMemoryTier(val: SQLOutputValue | undefined): MemoryTier {
  const s = String(val);
  if (s === "working" || s === "episodic" || s === "semantic" || s === "procedural") {
    return s;
  }
  return "semantic";
}

function parseMemoryStatus(val: SQLOutputValue | undefined): MemoryStatus {
  const s = String(val);
  if (s === "active" || s === "superseded" || s === "archived" || s === "invalidated") {
    return s;
  }
  return "active";
}

function parseSourceAuthority(val: SQLOutputValue | undefined): SourceAuthority {
  const s = String(val);
  if (s === "user_explicit" || s === "verified_code" || s === "agent_inferred") {
    return s;
  }
  return "agent_inferred";
}

function parseEmbeddingStatus(val: SQLOutputValue | undefined): EmbeddingStatus {
  const s = String(val);
  if (s === "ready" || s === "pending" || s === "skipped") {
    return s;
  }
  return "pending";
}

function parseLinkProvenance(val: SQLOutputValue | undefined): LinkProvenance {
  const s = String(val);
  if (s === "explicit" || s === "extracted" || s === "heuristic" || s === "unknown") {
    return s;
  }
  return "unknown";
}

function mapRowToRecord(row: SqlRow): MemoryRecord {
  return {
    id: String(row.id),
    repoId: String(row.repo_id),
    sessionId: row.session_id !== null && row.session_id !== undefined ? String(row.session_id) : null,
    tier: parseMemoryTier(row.tier),
    status: parseMemoryStatus(row.status),
    topicKey: row.topic_key !== null && row.topic_key !== undefined ? String(row.topic_key) : null,
    content: String(row.content),
    contentHash: String(row.content_hash),
    tokenCount: Number(row.token_count ?? 0),
    sourceAuthority: parseSourceAuthority(row.source_authority),
    validityScore: Number(row.validity_score ?? 1),
    conflictFlagged: Boolean(Number(row.conflict_flagged ?? 0)),
    supersededBy:
      row.superseded_by !== null && row.superseded_by !== undefined
        ? String(row.superseded_by)
        : null,
    filePaths: safeParseStringArray(String(row.file_paths_json ?? "[]")),
    symbols: safeParseStringArray(String(row.symbols_json ?? "[]")),
    tags: safeParseStringArray(String(row.tags_json ?? "[]")),
    embeddingStatus: parseEmbeddingStatus(row.embedding_status),
    accessCount: Number(row.access_count ?? 0),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    expiresAt:
      row.expires_at !== null && row.expires_at !== undefined ? String(row.expires_at) : null,
  };
}

function safeParseStringArray(json: string): string[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch (err) {
    logger.debug("Malformed JSON array column in SQLite row; defaulting to empty array", err);
    return [];
  }
}

function normalizeL2(vec: Float32Array): Float32Array {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i]!;
    sumSq += v * v;
  }
  if (sumSq <= 1e-12) return new Float32Array(vec.length);
  const invNorm = 1 / Math.sqrt(sumSq);
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i++) {
    out[i] = vec[i]! * invNorm;
  }
  return out;
}

function float32ToBytes(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
}

function bytesToFloat32(bytes: Uint8Array): Float32Array {
  const alignedCopy = new Uint8Array(bytes.byteLength);
  alignedCopy.set(bytes);
  return new Float32Array(alignedCopy.buffer);
}

const COMMON_TRAILING_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "py",
  "go",
  "rs",
  "md",
  "json",
  "yml",
  "yaml",
  "toml",
  "sql",
  "sh",
  "ps1",
]);

/**
 * Sanitizes free-form developer/code search strings into safe FTS5 disjunctive expressions.
 *
 * Works in tandem with `tokenize = 'unicode61'` (which splits on `.`, `/`, `-`, `_`, `:`):
 * - Delimited identifiers (`tsup.config.ts`, `build.tsup_externals`, `sqlite-vec`, `node:sqlite`)
 *   emit an exact adjacent phrase (`"tsup config ts"`) for high BM25 precision PLUS individual
 *   sub-token clauses so partial/single-word searches (`"tsup"`) match mid-path or mid-topic tokens.
 * - Trailing file extensions on dotted paths are kept inside the exact phrase but omitted as standalone
 *   `OR` terms so querying `tsup.config.ts` does not match every `.ts` file in the repository.
 * - Alphanumeric tokens of length >= 3 use FTS5 prefix matching (`"token"*`).
 * - Only Unicode letters and digits ever enter quotes, preventing FTS5 syntax errors on arbitrary symbols.
 */
export function buildSafeFts5Query(rawQuery: string): string {
  const chunks = rawQuery
    .trim()
    .split(/\s+/)
    .filter((c) => c.length > 0)
    .slice(0, 20);

  if (chunks.length === 0) return "";

  const clauses = new Set<string>();

  for (const chunk of chunks) {
    const subTokens = chunk.match(/[\p{L}\p{N}]+/gu) ?? [];
    if (subTokens.length === 0) continue;

    const hasDotDelimiter = chunk.includes(".");
    if (subTokens.length >= 2) {
      const phrase = subTokens.slice(0, 8).join(" ");
      clauses.add(`"${phrase}"`);
    }

    for (let i = 0; i < subTokens.length; i++) {
      const sub = subTokens[i]!;
      const isTrailingFileExt =
        hasDotDelimiter &&
        subTokens.length >= 2 &&
        i === subTokens.length - 1 &&
        COMMON_TRAILING_EXTENSIONS.has(sub.toLowerCase());

      if (isTrailingFileExt) continue;

      if (sub.length >= 3) {
        clauses.add(`"${sub}"*`);
      } else if (sub.length === 2) {
        clauses.add(`"${sub}"`);
      }
      if (clauses.size >= 28) break;
    }

    if (clauses.size >= 28) break;
  }

  return [...clauses].join(" OR ");
}
