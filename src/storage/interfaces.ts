import type {
  ClassifiedMemoryCandidate,
  ConsolidationCandidateCluster,
  DiagnosticStorageSummary,
  ImportMode,
  IntegrityReport,
  ParsedImportBundle,
  RepositoryExportSnapshot,
  ResolveConflictInput,
  ResolveConflictResult,
  MemoryRecord,
  MemoryStatus,
  MemoryTier,
  ResolvedRepoIdentity,
} from "../types/memory.js";

/**
 * How the configured embedding model compares with the vector index stored in the database.
 * Anything other than `ok` disables vector search and vector writes for that database.
 */
export type EmbeddingIndexStatus = "ok" | "mismatch_dims" | "mismatch_model";
export interface EmbeddingIndexState {
  status: EmbeddingIndexStatus;
  /** Dimension of the vector table actually in the database (`embedding float[N]`). */
  indexDimensions: number;
  /** Model recorded in `rex_meta` when the index was built. */
  indexModel: string;
}
export interface VectorSearchHit {
  memoryId: string;
  similarity: number;
}

export interface LexicalSearchHit {
  memoryId: string;
  bm25Rank: number;
}

export interface PersistMemoryInput {
  id: string;
  candidate: ClassifiedMemoryCandidate;
  vector: Float32Array | null;
  supersedeIds: string[];
  conflictWithIds: string[];
}

export interface StorageStatsSnapshot {
  dbPath: string;
  dbSizeBytes: number;
  sqliteVecEnabled: boolean;
  dataVersion: number;
  countsByTier: Record<MemoryTier, number>;
  supersededCount: number;
  archivedCount: number;
  pendingEmbeddingsCount: number;
  unresolvedConflictsCount: number;
}

/**
 * Local-First, Cloud-Ready Storage Adapter Contract.
 *
 * Default implementation uses embedded `node:sqlite` + `FTS5` + `sqlite-vec` per repository.
 * Can be swapped with a remote Postgres/pgvector, Supabase, or Turso adapter without
 * altering any of the 6 memory pipeline stages.
 */
export interface IMemoryStorageAdapter {
  readonly repoId: string;
  readonly connectionGeneration: number;
  readonly canonicalRoot: string;
  /** True for an inspection-only adapter: it never migrates or writes, and write calls throw. */
  readonly readOnly: boolean;

  /** False when the database file has no Rex tables (for example an empty file). */
  isInitialized(): boolean;
  /** The `user_version` in the file, and whether opening it for writing would migrate it. */
  getSchemaInfo(): { schemaVersion: number; migrationPending: boolean };

  /**
   * Reads SQLite `PRAGMA data_version` (or remote revision counter) to detect external
   * mutations from sibling IDE windows and invalidate stale in-memory LRU cache entries.
   */
  getDataVersion(): number;
  /** Compares the configured embedding model with the stored vector index. */
  getEmbeddingIndexState(): EmbeddingIndexState;
  /** Active memories that should have a vector, with the hash that proves the text is unchanged. */
  listActiveForReindex(): Array<{ id: string; content: string; contentHash: string }>;
  /**
   * Replaces the whole vector index in one transaction: drops and recreates the vector table with
   * the configured dimension, writes the supplied vectors, and updates `rex_meta`. Records changed
   * since the vectors were computed stay `pending`. Throws, and changes nothing, on any failure.
   */
  rebuildEmbeddingIndex(
    vectors: ReadonlyMap<string, { contentHash: string; vector: Float32Array }>
  ): { reindexed: number; skipped: number };

  /** Executes synchronous storage work under one writer lock. */
  writeBatch(fn: () => undefined): void;
  validateSupersedeTargets(ids: readonly string[], authority: MemoryRecord["sourceAuthority"]): void;
  resolveConflictAtomic(
    input: ResolveConflictInput,
    merge?: Pick<PersistMemoryInput, "id" | "candidate" | "vector">
  ): ResolveConflictResult;

  findByContentHash(contentHash: string): MemoryRecord | null;
  findActiveByTopicKey(topicKey: string): MemoryRecord[];
  getMemoriesByIds(ids: readonly string[]): MemoryRecord[];

  listMemories(filter?: {
    statuses?: MemoryStatus[];
    tiers?: MemoryTier[];
    sessionId?: string;
    conflictOnly?: boolean;
    limit?: number;
  }): MemoryRecord[];

  /**
   * Atomically persists a classified memory, updates FTS5, vector index, knowledge graph
   * entities/edges, and supersedes/flags older records in a single ACID transaction.
   */
  persistAtomic(input: PersistMemoryInput): MemoryRecord;

  touchMemoryAccess(ids: readonly string[], timestamp?: string): void;

  /**
   * Dense KNN search using `sqlite-vec` (or exact Float32Array cosine fallback).
   */
  searchVector(
    queryVector: Float32Array,
    options: {
      limit: number;
      tiers?: MemoryTier[];
      includeHistory?: boolean;
    }
  ): VectorSearchHit[];

  /**
   * Sparse BM25 full-text search over content, topic_key, file_paths, and code symbols.
   */
  searchLexical(
    queryText: string,
    options: {
      limit: number;
      tiers?: MemoryTier[];
      includeHistory?: boolean;
    }
  ): LexicalSearchHit[];

  /**
   * 1-hop knowledge graph lookup returning active memory IDs linked to given files or symbols.
   */
  findMemoriesByEntities(
    filePaths: readonly string[],
    symbols: readonly string[],
    includeHistory?: boolean
  ): string[];

  /**
   * Bounded 2-hop knowledge graph expansion (`WITH RECURSIVE`) across shared non-hub entities
   * (`memory_entities`) and memory edges (`SUPERSEDES`, `CONFLICTS_WITH`), returning active,
   * non-expired memory IDs only.
   */
  findMemoriesBy2Hop(
    seedMemoryIds: readonly string[],
    filePaths: readonly string[],
    symbols: readonly string[],
    options?: {
      limit?: number;
      maxHubDegree?: number;
    }
  ): string[];

  /**
   * Explicitly updates memory status (`superseded`, `archived`, `invalidated`) and logs audit trail.
   */
  transitionStatuses(
    ids: readonly string[],
    newStatus: MemoryStatus,
    options?: {
      supersededBy?: string | null;
      clearConflictFlag?: boolean;
      reason?: string;
    }
  ): number;

  /**
   * Incremental indexing support: fetches active records still waiting for vector embeddings
   * (`embedding_status = 'pending'`).
   */
  listPendingEmbeddings(limit: number): MemoryRecord[];

  updateEmbedding(memoryId: string, vector: Float32Array): boolean;

  /**
   * Maintenance & pruning operations (Stage 5).
   */
  pruneMetadata(aggressive: boolean, dryRun: boolean): {
    expiredArchived: number; duplicatesMerged: number; decayedArchived: number;
  };
  archiveExpiredMemories(nowIso: string, dryRun: boolean): number;
  deduplicateActiveMemories(dryRun: boolean): number;
  archiveDecayedEpisodicMemories(cutoffIso: string, maxAccessCount: number, dryRun: boolean): number;
  findEpisodicConsolidationClusters(minClusterSize: number): ConsolidationCandidateCluster[];

  /**
   * Returns raw original-case `file_paths_json` entries across active, non-expired memories
   * ordered by `updated_at DESC, id ASC` for read-only link health inspection.
   */
  listActiveFilePaths(): string[];

  /**
   * Reads a complete deterministic snapshot of memories, entities, links, edges, audit history,
   * and metadata for read-only JSONL/Markdown export. Never writes or migrates.
   */
  exportSnapshot(identity: Pick<ResolvedRepoIdentity, "displayName" | "canonicalRoot">): RepositoryExportSnapshot;

  /**
   * Atomically imports a pre-validated JSONL bundle in `merge` (idempotent by ID and active
   * content hash) or `replace` mode, re-keying records and entity hashes to `this.repoId`.
   */
  importSnapshot(
    bundle: ParsedImportBundle,
    options: { mode: ImportMode }
  ): { imported: number; skipped: number };

  /**
   * Runs a strictly read-only integrity check over SQLite B-trees (`PRAGMA integrity_check`),
   * foreign keys (`PRAGMA foreign_key_check`), `memories_fts` row/index consistency, and orphan
   * entity/edge/`superseded_by` references.
   */
  checkIntegrity(): IntegrityReport;

  /**
   * Returns strictly read-only, deterministic diagnostic summaries (hot modules, conflicts,
   * unread active memories, supersede chains, entity and provenance counts) without writing.
   */
  getDiagnosticSummary(): DiagnosticStorageSummary;

  getStats(): StorageStatsSnapshot;
  close(): void;
}

export interface IStoragePool {
  /** True when a database file exists for the repository. Creates nothing. */
  hasDatabase(identity: ResolvedRepoIdentity): boolean;
  /** Short-lived read-only adapter for inspection. Never creates, migrates or writes. Throws if no database exists. */
  withReadOnlyAdapter<T>(identity: ResolvedRepoIdentity, use: (adapter: IMemoryStorageAdapter) => T | Promise<T>): Promise<T>;
  withAdapter<T>(identity: ResolvedRepoIdentity, use: (adapter: IMemoryStorageAdapter) => T | Promise<T>): Promise<T>;
  closeAll(): void;
}
