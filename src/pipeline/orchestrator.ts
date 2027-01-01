import { checkSecret } from "../core/secret-guard.js";
import fs from "node:fs";
import path from "node:path";
import type { RexConfig } from "../config/env.js";
import { embeddingNoticeCandidates, indexNotice } from "../core/index-notice.js";
import { checkLinkHealth } from "../core/link-checker.js";
import { logger } from "../core/logger.js";
import { formatRepositoryExport } from "../core/memory-export.js";
import { parseAndValidateImportJsonl } from "../core/memory-import.js";
import { formatDiagnosticReport, REPORT_PRIVACY_WARNING } from "../core/memory-report.js";
import {
  buildRepoMappingPlan,
  exportLegacyRepoToJsonl,
  isValidRepoIdName,
} from "../core/repo-mapper.js";
import {
  assertAuthorityWithinLimit,
  assertMergeSourcesWithinLimit,
  capAuthority,
  RexError,
} from "../core/trust.js";
import { RepoResolver } from "../core/repo-resolver.js";
import { LexicalFallbackEmbeddingProvider } from "../embeddings/fallback-provider.js";
import type { IEmbeddingProvider } from "../embeddings/interface.js";
import { OnnxLocalEmbeddingProvider } from "../embeddings/onnx-provider.js";
import { HotMemoryCache } from "../storage/hot-cache.js";
import type { IMemoryStorageAdapter, IStoragePool } from "../storage/interfaces.js";
import { SqliteStoragePool } from "../storage/sqlite/storage-pool.js";
import type {
  ApplyRepoIdMappingResult,
  ClassifiedMemoryCandidate,
  DiagnosticReport,
  ExportFormat,
  ImportMemoriesResult,
  ImportMode,
  MemoryInputEntry,
  MemoryRecord,
  MemoryTier,
  PruneResult,
  PruneStrategy,
  ReindexResult,
  RepoIdMappingPlan,
  ReportFormat,
  RepositoryExportSnapshot,
  NotInitializedStatusReport,
  RepoStatusReport,
  ResolveConflictInput,
  ResolveConflictResult,
  ResolvedRepoIdentity,
  RetrievalResult,
  StoreBatchResult,
} from "../types/memory.js";
import { ingestMemoryEntry } from "./stage1-ingestion.js";
import { classifyMemoryEvent } from "./stage2-classify.js";
import { analyzeMemoryConflicts } from "./stage3-conflict.js";
import { generateMemoryId, persistMemoryStage } from "./stage4-persist.js";
import { backfillPendingEmbeddings, runPruneAndMaintenanceStage } from "./stage5-prune.js";
import { retrieveMemoriesTwoStage } from "./stage6-retrieve.js";

/**
 * Coordinates all 6 stages of the Dynamic Code Memory lifecycle across isolated repositories.
 */
export class MemoryPipelineOrchestrator {
  public readonly config: RexConfig;
  public readonly repoResolver: RepoResolver;
  public readonly storagePool: IStoragePool;
  public readonly hotCache: HotMemoryCache;
  public readonly embeddingProvider: IEmbeddingProvider;

  private readonly writeCounters = new Map<string, number>();
  private readonly maintenanceInFlight = new Set<string>();
  private stopping = false;
  private shutdownPromise?: Promise<void>;
  private readonly jobs = new Set<Promise<void>>();
  private lastTouchedIdentity: ResolvedRepoIdentity | null = null;

  constructor(
    config: RexConfig,
    deps?: {
      repoResolver?: RepoResolver;
      storagePool?: IStoragePool;
      hotCache?: HotMemoryCache;
      embeddingProvider?: IEmbeddingProvider;
    }
  ) {
    this.config = config;
    this.repoResolver =
      deps?.repoResolver ?? new RepoResolver({
        shareGitWorktrees: config.shareGitWorktrees,
        allowedRoots: config.allowedRoots,
      });
    this.hotCache = deps?.hotCache ?? new HotMemoryCache(config.hotCacheMaxItems);

    this.storagePool = deps?.storagePool ?? new SqliteStoragePool(config, (repoId) => {
      this.hotCache.invalidateRepo(repoId);
      this.writeCounters.delete(repoId);
    });

    if (deps?.embeddingProvider) {
      this.embeddingProvider = deps.embeddingProvider;
    } else if (config.embeddingMode === "bm25-only") {
      this.embeddingProvider = new LexicalFallbackEmbeddingProvider(config.embeddingDims);
    } else {
      this.embeddingProvider = new OnnxLocalEmbeddingProvider({
        modelId: config.embeddingModel,
        offlineOnly: config.offlineOnly,
        queryPrefix: config.embeddingProfile.queryPrefix,
        documentPrefix: config.embeddingProfile.documentPrefix,
        dimensions: config.embeddingDims,
        modelsDir: config.modelsDir,
        idleTimeoutMs: config.embeddingIdleTimeoutMs,
        onReady: () => {
          this.scheduleBackgroundBackfill();
        },
      });
    }
  }

  /**
   * Executes Stages 1 -> 4 synchronously (plus non-blocking throttled Stage 5 maintenance).
   */
  public async storeBatch(params: {
    projectPath?: string;
    sessionId?: string;
    entries: MemoryInputEntry[];
  }): Promise<StoreBatchResult> {
    // Refuse the whole batch before resolving, embedding or writing anything.
    if (this.config.blockSecrets) {
      checkSecret("session_id", params.sessionId);
      for (const [i, entry] of params.entries.entries()) {
        checkSecret(`entries[${i}].content`, entry.content);
        checkSecret(`entries[${i}].topic_key`, entry.topicKey);
        checkSecret(`entries[${i}].tags`, entry.tags);
        checkSecret(`entries[${i}].symbols`, entry.symbols);
        checkSecret(`entries[${i}].file_paths`, entry.filePaths);
      }
    }
    assertAuthorityWithinLimit(params.entries, this.config.maxAuthority);
    const identity = this.repoResolver.resolve(params.projectPath);
    this.lastTouchedIdentity = identity;
    const prepared: Array<{ classified: ClassifiedMemoryCandidate; vector: Float32Array | null }> = [];

    const stored: StoreBatchResult["stored"] = [];
    const conflicts: StoreBatchResult["conflicts"] = [];
    let anyVectorComputed = false;

    for (const rawEntry of params.entries) {
      // Stage 1: Ingestion & entity extraction
      const ingested = ingestMemoryEntry(rawEntry, {
        repoId: identity.repoId,
        canonicalRoot: identity.canonicalRoot,
        sessionId: params.sessionId,
      });

      // Stage 2: 4-tier classification & lifecycle policy
      const classified = classifyMemoryEvent(ingested);

      // Non-blocking vector generation (never blocks on initial ONNX download/load)
      const vector = classified.requiresEmbedding
        ? await this.embeddingProvider.tryEmbedNonBlocking(classified.normalizedContent)
        : null;
      if (vector) anyVectorComputed = true;

      prepared.push({ classified, vector });
    }

    // The write transaction itself is synchronous.
    return this.storagePool.withAdapter(identity, (adapter) => {
      adapter.writeBatch(() => {
        for (const { classified, vector } of prepared) {
          const analysis = analyzeMemoryConflicts(classified, vector, adapter);
          const outcome = persistMemoryStage(classified, analysis, vector, adapter);
          stored.push(outcome.receipt);
          conflicts.push(...outcome.flaggedConflicts);
        }
      });
      this.hotCache.invalidateRepo(identity.repoId);

      // Throttled Stage 5 maintenance off the synchronous write critical path
      this.bumpWriteCounterAndMaybePrune(identity, params.entries.length);

      return {
        repoId: identity.repoId,
        stored,
        conflicts,
        embeddingModeUsed:
          anyVectorComputed || this.embeddingProvider.isReady() ? "onnx-ready" : "bm25-deferred",
      };
    });
  }

  /**
   * Executes Stage 6 Two-Stage Hybrid Retrieval under a strict token budget.
   */
  public async retrieve(params: {
    query: string;
    projectPath?: string;
    activeFiles?: string[];
    tiers?: MemoryTier[];
    maxTokens: number;
    includeHistory?: boolean;
    sessionId?: string;
  }): Promise<RetrievalResult> {
    const identity = this.repoResolver.resolve(params.projectPath);
    this.lastTouchedIdentity = identity;
    return this.storagePool.withAdapter(identity, (adapter) => {
      return retrieveMemoriesTwoStage(
        {
          repoId: identity.repoId,
          query: params.query,
          activeFiles: params.activeFiles,
          tiers: params.tiers,
          maxTokens: params.maxTokens,
          includeHistory: params.includeHistory,
          sessionId: params.sessionId,
          enableGraph2Hop: this.config.enableGraph2Hop,
        },
        adapter,
        this.embeddingProvider,
        this.hotCache,
        identity.canonicalRoot
      );
    });
  }

  /**
   * Explicitly resolves flagged conflicts or replaces outdated architectural plans.
   */
  public async resolveConflict(
    params: Omit<ResolveConflictInput, "repoId"> & { projectPath?: string }
  ): Promise<ResolveConflictResult> {
    const identity = this.repoResolver.resolve(params.projectPath);
    this.lastTouchedIdentity = identity;
    let merge: Parameters<IMemoryStorageAdapter["resolveConflictAtomic"]>[1];
    if (params.resolution === "merge") {
      if (this.config.blockSecrets) {
        checkSecret("merged_content", params.mergedContent);
        checkSecret("merged_topic_key", params.mergedTopicKey);
      }
      if (!params.mergedContent || params.mergedContent.trim().length < 3) {
        throw new Error("merged_content is required when resolution is 'merge'.");
      }
      const ids = [...params.losingIds, ...(params.winningId ? [params.winningId] : [])];
      const records = await this.storagePool.withAdapter(identity, (adapter) => adapter.getMemoriesByIds(ids));
      // Refuse before anything is classified, embedded or written (task 1.15).
      assertMergeSourcesWithinLimit(records, this.config.maxAuthority);
      const candidate = classifyMemoryEvent(ingestMemoryEntry({
        content: params.mergedContent,
        tier: params.mergedTier ?? "semantic",
        topicKey: params.mergedTopicKey ?? records.find((r) => r.topicKey)?.topicKey ?? undefined,
        filePaths: [...new Set(records.flatMap((r) => r.filePaths))],
        symbols: [...new Set(records.flatMap((r) => r.symbols))],
        // A merge result is created by Rex, so REX_MAX_AUTHORITY caps it like any client-sent authority.
        sourceAuthority: capAuthority("user_explicit", this.config.maxAuthority),
      }, identity));
      const vector = await this.embeddingProvider.tryEmbedNonBlocking(candidate.normalizedContent);
      merge = { id: generateMemoryId(), candidate, vector };
    }

    return this.storagePool.withAdapter(identity, (adapter) => {
      const result = adapter.resolveConflictAtomic({ ...params, repoId: identity.repoId }, merge);
      this.hotCache.invalidateRepo(identity.repoId);
      if (merge && result.activeId === merge.id) this.bumpWriteCounterAndMaybePrune(identity, 1);
      return result;
    });
  }

  /**
   * Executes Stage 5 Active Pruning, Backfill & Consolidation Inspection on demand.
   */
  public async prune(params: {
    projectPath?: string;
    strategy: PruneStrategy;
    dryRun: boolean;
  }): Promise<PruneResult> {
    const identity = this.repoResolver.resolve(params.projectPath);
    if (params.dryRun) return this.dryRunPrune(identity, params.strategy);
    this.lastTouchedIdentity = identity;
    return this.storagePool.withAdapter(identity, (adapter) => {
      return runPruneAndMaintenanceStage(adapter, this.embeddingProvider, this.hotCache, {
        strategy: params.strategy,
        dryRun: params.dryRun,
        backfillLimit: 30,
      });
    });
  }

  /**
   * `dry_run: true`: counts what a real prune would do, through a read-only connection. It creates
   * no database, runs no migration and writes nothing.
   */
  private async dryRunPrune(identity: ResolvedRepoIdentity, strategy: PruneStrategy): Promise<PruneResult> {
    const result = this.storagePool.hasDatabase(identity)
      ? await this.storagePool.withReadOnlyAdapter(identity, (adapter) => {
          this.lastTouchedIdentity = identity;
          return adapter.isInitialized()
            ? runPruneAndMaintenanceStage(adapter, this.embeddingProvider, this.hotCache, { strategy, dryRun: true })
            : null;
        })
      : null;
    return result ?? {
      repoId: identity.repoId,
      dryRun: true,
      strategy,
      expiredArchived: 0,
      duplicatesMerged: 0,
      decayedArchived: 0,
      pendingEmbeddingsBackfilled: 0,
      consolidationCandidates: [],
      status: "not_initialized",
    };
  }

  /**
   * Rebuilds the vector index of one existing repository with the configured embedding model.
   * Embeddings are computed first, outside the database lock. The index is then swapped in one
   * transaction, so a failure at any point leaves the previous index and all memories untouched.
   * CLI only (`--reindex`); no MCP tool calls this.
   */
  public async reindexEmbeddings(projectPath?: string): Promise<ReindexResult> {
    if (this.embeddingProvider.configuredMode === "bm25-only") {
      throw new Error("Reindex needs an embedding model, but REX_EMBEDDING_MODE is bm25-only.");
    }
    const identity = this.repoResolver.resolve(projectPath);
    this.lastTouchedIdentity = identity;
    const dbPath = path.join(this.config.reposDir, identity.repoId, "memory.db");
    if (!fs.existsSync(dbPath)) {
      throw new Error(`No Rex database exists for '${identity.canonicalRoot}' (expected ${dbPath}).`);
    }
    const records = await this.storagePool.withAdapter(identity, (adapter) => adapter.listActiveForReindex());
    // Loads and verifies the model, so a missing or broken model fails before the index is touched.
    await this.embeddingProvider.warmupBlocking();
    const vectors = new Map<string, { contentHash: string; vector: Float32Array }>();
    for (const record of records) {
      const vector = await this.embeddingProvider.tryEmbedNonBlocking(record.content);
      if (!vector) throw new Error(`The embedding model returned no vector for memory ${record.id}. Check that REX_EMBEDDING_DIMS (${this.config.embeddingDims}) matches '${this.config.embeddingModel}'.`);
      vectors.set(record.id, { contentHash: record.contentHash, vector });
    }
    return this.storagePool.withAdapter(identity, (adapter) => {
      const previousStatus = adapter.getEmbeddingIndexState().status;
      const { reindexed, skipped } = adapter.rebuildEmbeddingIndex(vectors);
      this.hotCache.invalidateRepo(identity.repoId);
      const index = adapter.getEmbeddingIndexState();
      return {
        repoId: identity.repoId,
        reindexed,
        skipped,
        previousStatus,
        indexDimensions: index.indexDimensions,
        indexModel: index.indexModel,
      };
    });
  }

  /**
   * Read-only export of one repository's memories, graph links, supersede/conflict edges,
   * audit log, and metadata as JSONL or a single compact Markdown document (ADR 0002 & ADR 0004 #5).
   * Enforces `REX_ALLOWED_ROOTS` and never creates, migrates, or modifies any database file.
   */
  public async exportMemories(params?: {
    projectPath?: string;
    format?: ExportFormat;
    exportedAt?: string;
  }): Promise<{
    repoId: string;
    format: ExportFormat;
    output: string;
    counts: RepositoryExportSnapshot["counts"];
  }> {
    const format: ExportFormat = params?.format ?? "jsonl";
    const identity = this.repoResolver.resolve(params?.projectPath);
    if (!this.storagePool.hasDatabase(identity)) {
      throw new Error(
        `No Rex database exists for '${identity.canonicalRoot}' (repository is not initialized).`
      );
    }
    const snapshot = await this.storagePool.withReadOnlyAdapter(identity, (adapter) => {
      if (!adapter.isInitialized()) {
        throw new Error(
          `No Rex database exists for '${identity.canonicalRoot}' (database is not initialized).`
        );
      }
      this.lastTouchedIdentity = identity;
      return adapter.exportSnapshot(identity);
    });
    return {
      repoId: identity.repoId,
      format,
      output: formatRepositoryExport(snapshot, format, params?.exportedAt),
      counts: snapshot.counts,
    };
  }

  /**
   * Validates and atomically imports a JSONL export payload into one repository (`merge` or `replace`).
   * Enforces `REX_ALLOWED_ROOTS`, `REX_MAX_AUTHORITY`, and cross-`repo_id` confirmation (`fromRepoId` or `allowRepoRemap`).
   * If any line fails validation or repo_id mismatches without explicit confirmation, zero writes occur.
   */
  public async importMemories(params: {
    jsonlContent: string;
    projectPath?: string;
    mode?: ImportMode;
    confirm?: boolean;
    allowRepoRemap?: boolean;
    fromRepoId?: string;
  }): Promise<ImportMemoriesResult> {
    const mode: ImportMode = params.mode ?? "merge";
    if (mode === "replace" && params.confirm !== true) {
      throw new RexError(
        "CONFIRMATION_REQUIRED",
        "Importing with --mode replace deletes existing memories before importing and requires explicit confirmation (--confirm). Nothing was changed."
      );
    }
    const identity = this.repoResolver.resolve(params.projectPath);
    const parsed = parseAndValidateImportJsonl(params.jsonlContent, this.config.blockSecrets);

    if (parsed.errors.length > 0) {
      return {
        ok: false,
        repoId: identity.repoId,
        sourceRepoId: parsed.sourceRepoId,
        remappedRepoId: false,
        mode,
        imported: 0,
        skipped: 0,
        errors: parsed.errors,
      };
    }

    const sourceRepoIds = new Set<string>();
    if (parsed.sourceRepoId) sourceRepoIds.add(parsed.sourceRepoId);
    for (const mem of parsed.memories) {
      if (mem.repoId) sourceRepoIds.add(mem.repoId);
    }

    const expectedFrom = params.fromRepoId?.trim();
    if (expectedFrom) {
      for (const srcId of sourceRepoIds) {
        if (srcId !== expectedFrom) {
          throw new RexError(
            "REPO_ID_MISMATCH",
            `Export file carries source repo_id '${srcId}', which does not match --from-repo '${expectedFrom}' (target repo_id '${identity.repoId}'). Nothing was imported.`
          );
        }
      }
    }

    let remappedRepoId = false;
    for (const srcId of sourceRepoIds) {
      if (srcId !== identity.repoId) {
        remappedRepoId = true;
        const confirmed = params.allowRepoRemap === true || expectedFrom === srcId;
        if (!confirmed) {
          throw new RexError(
            "REPO_ID_MISMATCH",
            `Export file comes from repo_id '${srcId}', whereas target project '${identity.canonicalRoot}' resolves to repo_id '${identity.repoId}'. Refusing cross-repository import by default. Pass --from-repo ${srcId} or --allow-repo-remap to confirm remapping. Nothing was imported.`
          );
        }
      }
    }

    assertAuthorityWithinLimit(
      parsed.memories.map((m) => ({
        content: m.content,
        tier: m.tier,
        sourceAuthority: m.sourceAuthority,
      })),
      this.config.maxAuthority
    );

    this.lastTouchedIdentity = identity;
    const outcome = await this.storagePool.withAdapter(identity, (adapter) => {
      const res = adapter.importSnapshot(parsed, { mode });
      this.hotCache.invalidateRepo(identity.repoId);
      return res;
    });

    if (outcome.imported > 0 && this.embeddingProvider.isReady()) {
      this.scheduleBackgroundBackfill();
    }

    return {
      ok: true,
      repoId: identity.repoId,
      sourceRepoId: parsed.sourceRepoId,
      remappedRepoId,
      mode,
      imported: outcome.imported,
      skipped: outcome.skipped,
      errors: [],
    };
  }

  /**
   * Read-only discovery of existing databases in `REX_MEMORY_DIR/repos` and proposed old -> new
   * `repo_id` matches for a moved or re-cloned project. Never writes or migrates any database.
   */
  public planRepoIdMapping(projectPath?: string): RepoIdMappingPlan {
    const identity = this.repoResolver.resolve(projectPath);
    return buildRepoMappingPlan(
      this.config.reposDir,
      identity,
      this.storagePool.hasDatabase(identity)
    );
  }

  /**
   * Merges (or replaces) memories from an existing legacy `fromRepoId` database into the target
   * project's resolved `repoId`. Requires explicit `confirm: true` (R4) and never deletes the
   * source database unless `deleteSource: true` is also explicitly confirmed.
   */
  public async applyRepoIdMapping(params: {
    fromRepoId: string;
    projectPath?: string;
    mode?: ImportMode;
    confirm: boolean;
    deleteSource?: boolean;
  }): Promise<ApplyRepoIdMappingResult> {
    if (params.confirm !== true) {
      throw new RexError(
        "CONFIRMATION_REQUIRED",
        "Merging or deleting a legacy repo_id requires explicit confirmation (--confirm). Nothing was changed."
      );
    }

    const identity = this.repoResolver.resolve(params.projectPath);
    const fromRepoId = params.fromRepoId.trim();
    if (!isValidRepoIdName(fromRepoId)) {
      throw new Error(`Invalid source repo_id '${params.fromRepoId}'.`);
    }
    if (fromRepoId === identity.repoId) {
      throw new Error(`Source repo_id '${fromRepoId}' is already the active repo_id for '${identity.canonicalRoot}'.`);
    }

    const jsonlContent = exportLegacyRepoToJsonl(this.config, fromRepoId);
    const mode: ImportMode = params.mode ?? "merge";
    const imported = await this.importMemories({
      jsonlContent,
      projectPath: params.projectPath,
      mode,
      confirm: params.confirm,
      fromRepoId,
    });

    let sourceDeleted = false;
    if (params.deleteSource === true && imported.ok) {
      const sourceDir = path.join(this.config.reposDir, fromRepoId);
      fs.rmSync(sourceDir, { recursive: true, force: true });
      sourceDeleted = true;
    }

    return {
      ok: imported.ok,
      fromRepoId,
      toRepoId: identity.repoId,
      mode,
      imported: imported.imported,
      skipped: imported.skipped,
      sourceDeleted,
    };
  }

  /**
   * Returns comprehensive health, isolation, cache, and embedding diagnostics for active repo.
   * Read-only: it never creates a database, never migrates one, and writes nothing.
   */
  public async getStatus(
    projectPath?: string,
    options?: { checkLinks?: boolean; checkIntegrity?: boolean }
  ): Promise<RepoStatusReport | NotInitializedStatusReport> {
    const identity = this.repoResolver.resolve(projectPath);
    const checkLinks = options?.checkLinks === true;
    const checkIntegrity = options?.checkIntegrity === true;
    const report = this.storagePool.hasDatabase(identity)
      ? await this.storagePool.withReadOnlyAdapter(identity, (adapter) => {
          this.lastTouchedIdentity = identity;
          return adapter.isInitialized()
            ? this.buildStatusReport(identity, adapter, { checkLinks, checkIntegrity })
            : null;
        })
      : null;
    if (report) return report;
    const [notice] = embeddingNoticeCandidates("ok", this.embeddingProvider.offlineLoadFailed);
    return {
      status: "not_initialized",
      ...(notice === undefined ? {} : { notice }),
      repoId: identity.repoId,
      canonicalRoot: identity.canonicalRoot,
      dbPath: path.join(this.config.reposDir, identity.repoId, "memory.db"),
      embeddingEngine: {
        configuredMode: this.embeddingProvider.configuredMode,
        modelId: this.embeddingProvider.modelId,
        dimensions: this.embeddingProvider.dimensions,
        runtimeState: this.embeddingProvider.getState(),
        loadedInRam: this.embeddingProvider.isReady(),
      },
    };
  }

  private buildStatusReport(
    identity: ResolvedRepoIdentity,
    adapter: IMemoryStorageAdapter,
    options?: { checkLinks?: boolean; checkIntegrity?: boolean }
  ): RepoStatusReport {
    const stats = adapter.getStats();
    const index = adapter.getEmbeddingIndexState();
    const [notice] = embeddingNoticeCandidates(index.status, this.embeddingProvider.offlineLoadFailed);
    const schema = adapter.getSchemaInfo();
    const linkHealth = options?.checkLinks
      ? checkLinkHealth(identity.canonicalRoot, adapter.listActiveFilePaths())
      : undefined;
    const integrity = options?.checkIntegrity ? adapter.checkIntegrity() : undefined;
    return {
      repoId: identity.repoId,
      canonicalRoot: identity.canonicalRoot,
      dbPath: stats.dbPath,
      dbSizeBytes: stats.dbSizeBytes,
      sqliteVecEnabled: stats.sqliteVecEnabled,
      dataVersion: stats.dataVersion,
      countsByTier: stats.countsByTier,
      supersededCount: stats.supersededCount,
      archivedCount: stats.archivedCount,
      pendingEmbeddingsCount: stats.pendingEmbeddingsCount,
      unresolvedConflictsCount: stats.unresolvedConflictsCount,
      hotCache: this.hotCache.getStats(),
      embeddingEngine: {
        configuredMode: this.embeddingProvider.configuredMode,
        modelId: this.embeddingProvider.modelId,
        dimensions: this.embeddingProvider.dimensions,
        runtimeState: this.embeddingProvider.getState(),
        loadedInRam: this.embeddingProvider.isReady(),
        indexStatus: index.status,
        indexDimensions: index.indexDimensions,
        indexModel: index.indexModel,
      },
      ...(linkHealth === undefined ? {} : { linkHealth }),
      ...(integrity === undefined ? {} : { integrity }),
      ...(notice === undefined ? {} : { notice }),
      ...(schema.migrationPending ? { schemaVersion: schema.schemaVersion, migrationPending: true as const } : {}),
    };
  }

  /**
   * Builds a strictly read-only, deterministic diagnostic report (never creates or migrates DBs).
   * Enforces `REX_ALLOWED_ROOTS` via `repoResolver.resolve()`.
   */
  public async generateReport(params?: {
    projectPath?: string;
    checkLinks?: boolean;
    checkIntegrity?: boolean;
    format?: ReportFormat;
    includeMermaid?: boolean;
  }): Promise<{ report: DiagnosticReport; format: ReportFormat; output: string }> {
    const format: ReportFormat = params?.format ?? "markdown";
    const checkLinks = params?.checkLinks === true;
    const checkIntegrity = params?.checkIntegrity === true;
    const includeMermaid = params?.includeMermaid === true;
    const identity = this.repoResolver.resolve(params?.projectPath);

    if (!this.storagePool.hasDatabase(identity)) {
      throw new Error(
        `No Rex database exists for '${identity.canonicalRoot}' (not_initialized).`
      );
    }

    const report = await this.storagePool.withReadOnlyAdapter(identity, (adapter) => {
      if (!adapter.isInitialized()) {
        throw new Error(
          `No Rex database exists for '${identity.canonicalRoot}' (not_initialized).`
        );
      }
      const stats = adapter.getStats();
      const index = adapter.getEmbeddingIndexState();
      const schema = adapter.getSchemaInfo();
      const integrity = checkIntegrity ? adapter.checkIntegrity() : undefined;
      const summary = adapter.getDiagnosticSummary();
      const linkHealth = checkLinks
        ? checkLinkHealth(identity.canonicalRoot, adapter.listActiveFilePaths())
        : undefined;
      const notice = indexNotice(index.status);

      const diagnostic: DiagnosticReport = {
        warning: REPORT_PRIVACY_WARNING,
        repoId: identity.repoId,
        displayName: identity.displayName,
        canonicalRoot: identity.canonicalRoot,
        dbPath: stats.dbPath,
        dbSizeBytes: stats.dbSizeBytes,
        schemaVersion: schema.schemaVersion,
        migrationPending: schema.migrationPending,
        sqliteVecEnabled: stats.sqliteVecEnabled,
        dataVersion: stats.dataVersion,
        latestUpdatedAt: summary.latestUpdatedAt,
        countsByTier: stats.countsByTier,
        supersededCount: stats.supersededCount,
        archivedCount: stats.archivedCount,
        pendingEmbeddingsCount: stats.pendingEmbeddingsCount,
        unresolvedConflictsCount: stats.unresolvedConflictsCount,
        embeddingIndex: {
          configuredMode: this.embeddingProvider.configuredMode,
          configuredModel: this.embeddingProvider.modelId,
          configuredDimensions: this.embeddingProvider.dimensions,
          indexStatus: index.status,
          indexModel: index.indexModel,
          indexDimensions: index.indexDimensions,
        },
        integrityCheck: integrity === undefined ? "skipped" : "performed",
        ...(integrity === undefined ? {} : { integrity }),
        ...(linkHealth === undefined ? {} : { linkHealth }),
        entityCountsByType: summary.entityCountsByType,
        provenanceCounts: summary.provenanceCounts,
        hotModules: summary.hotModules,
        unresolvedConflicts: summary.unresolvedConflicts,
        unreadActiveMemories: summary.unreadActiveMemories,
        supersedeChains: summary.supersedeChains,
        ...(notice === undefined ? {} : { notice }),
      };
      return diagnostic;
    });

    const output = formatDiagnosticReport(report, format, { includeMermaid });
    return { report, format, output };
  }
  /**
   * Builds a bounded record overview for MCP resource `memory://current/overview`.
   */
  public async getOverviewSnapshot(projectPath?: string): Promise<{
    repoId: string;
    canonicalRoot: string;
    proceduralRules: MemoryRecord[];
    semanticHighlights: MemoryRecord[];
    workingFocus: MemoryRecord[];
  }> {
    const identity = this.repoResolver.resolve(projectPath);
    return this.storagePool.withAdapter(identity, (adapter) => {
      return {
        repoId: identity.repoId,
        canonicalRoot: identity.canonicalRoot,
        proceduralRules: adapter.listMemories({
          statuses: ["active"],
          tiers: ["procedural"],
          limit: 8,
        }),
        semanticHighlights: adapter.listMemories({
          statuses: ["active"],
          tiers: ["semantic"],
          limit: 10,
        }),
        workingFocus: adapter.listMemories({
          statuses: ["active"],
          tiers: ["working"],
          limit: 5,
        }),
      };
    });
  }

  /**
   * Lists unresolved flagged conflicts for MCP resource `memory://current/conflicts`.
   */
  public async getUnresolvedConflicts(projectPath?: string): Promise<{
    repoId: string;
    conflicts: MemoryRecord[];
  }> {
    const identity = this.repoResolver.resolve(projectPath);
    return this.storagePool.withAdapter(identity, (adapter) => {
      return {
        repoId: identity.repoId,
        conflicts: adapter.listMemories({
          statuses: ["active"],
          conflictOnly: true,
          limit: 25,
        }),
      };
    });
  }

  public shutdown(): Promise<void> {
    this.stopping = true;
    return this.shutdownPromise ??= this.finishShutdown();
  }

  private async finishShutdown(): Promise<void> {
    try {
      await this.waitBriefly(Promise.allSettled([...this.jobs]));
      await this.waitBriefly(this.embeddingProvider.dispose());
    } finally {
      this.storagePool.closeAll();
    }
  }

  private async waitBriefly(task: Promise<unknown>): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([task, new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 1500);
      })]);
    } finally {
      clearTimeout(timer);
    }
  }

  private bumpWriteCounterAndMaybePrune(identity: ResolvedRepoIdentity, addedCount: number): void {
    const nextCount = (this.writeCounters.get(identity.repoId) ?? 0) + addedCount;
    if (nextCount < this.config.autoPruneWriteInterval) {
      this.writeCounters.set(identity.repoId, nextCount);
      return;
    }
    this.writeCounters.delete(identity.repoId);
    this.scheduleMaintenance(identity, (adapter) =>
      runPruneAndMaintenanceStage(adapter, this.embeddingProvider, this.hotCache, {
        strategy: "standard", dryRun: false, backfillLimit: 10,
      })
    );
  }

  private scheduleBackgroundBackfill(): void {
    if (!this.lastTouchedIdentity) return;
    this.scheduleMaintenance(this.lastTouchedIdentity, (adapter) =>
      backfillPendingEmbeddings(adapter, this.embeddingProvider, 15, this.hotCache)
    );
  }

  private scheduleMaintenance(
    identity: ResolvedRepoIdentity,
    run: (adapter: IMemoryStorageAdapter) => Promise<unknown>
  ): void {
    const { repoId } = identity;
    if (this.stopping || this.maintenanceInFlight.has(repoId)) return;
    this.maintenanceInFlight.add(repoId);
    const job = new Promise<void>((resolve) => setImmediate(resolve))
      .then(async () => {
        try {
          if (!this.stopping) {
            await this.storagePool.withAdapter(identity, async (adapter) => {
              if (!this.stopping) await run(adapter);
            });
          }
        } catch (err) {
          logger.debug("Background maintenance failed for " + repoId, err);
        } finally {
          this.maintenanceInFlight.delete(repoId);
          this.jobs.delete(job);
        }
      });
    this.jobs.add(job);
  }
}
