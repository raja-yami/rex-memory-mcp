import type { RexConfig } from "../config/env.js";
import { logger } from "../core/logger.js";
import { RepoResolver } from "../core/repo-resolver.js";
import { LexicalFallbackEmbeddingProvider } from "../embeddings/fallback-provider.js";
import type { IEmbeddingProvider } from "../embeddings/interface.js";
import { OnnxLocalEmbeddingProvider } from "../embeddings/onnx-provider.js";
import { HotMemoryCache } from "../storage/hot-cache.js";
import type { IStoragePool } from "../storage/interfaces.js";
import { SqliteStoragePool } from "../storage/sqlite/storage-pool.js";
import type {
  MemoryInputEntry,
  MemoryRecord,
  MemoryTier,
  PruneResult,
  PruneStrategy,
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
import { persistMemoryStage } from "./stage4-persist.js";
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
      deps?.repoResolver ?? new RepoResolver({ shareGitWorktrees: config.shareGitWorktrees });
    this.storagePool = deps?.storagePool ?? new SqliteStoragePool(config);
    this.hotCache = deps?.hotCache ?? new HotMemoryCache(config.hotCacheMaxItems);

    if (deps?.embeddingProvider) {
      this.embeddingProvider = deps.embeddingProvider;
    } else if (config.embeddingMode === "bm25-only") {
      this.embeddingProvider = new LexicalFallbackEmbeddingProvider(config.embeddingDims);
    } else {
      this.embeddingProvider = new OnnxLocalEmbeddingProvider({
        modelId: config.embeddingModel,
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
    const identity = this.repoResolver.resolve(params.projectPath);
    this.lastTouchedIdentity = identity;
    const adapter = this.storagePool.getAdapter(identity);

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

      // Stage 3: Conflict & supersede detection
      const conflictAnalysis = analyzeMemoryConflicts(classified, vector, adapter);

      // Stage 4: Atomic persistence + data_version cache invalidation
      const outcome = persistMemoryStage(
        classified,
        conflictAnalysis,
        vector,
        adapter,
        this.hotCache
      );

      stored.push(outcome.receipt);
      conflicts.push(...outcome.flaggedConflicts);
    }

    // Throttled Stage 5 maintenance off the synchronous write critical path
    this.bumpWriteCounterAndMaybePrune(identity, params.entries.length);

    return {
      repoId: identity.repoId,
      stored,
      conflicts,
      embeddingModeUsed:
        anyVectorComputed || this.embeddingProvider.isReady() ? "onnx-ready" : "bm25-deferred",
    };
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
    const adapter = this.storagePool.getAdapter(identity);

    return retrieveMemoriesTwoStage(
      {
        repoId: identity.repoId,
        query: params.query,
        activeFiles: params.activeFiles,
        tiers: params.tiers,
        maxTokens: params.maxTokens,
        includeHistory: params.includeHistory,
        sessionId: params.sessionId,
      },
      adapter,
      this.embeddingProvider,
      this.hotCache
    );
  }

  /**
   * Explicitly resolves flagged conflicts or replaces outdated architectural plans.
   */
  public async resolveConflict(
    params: Omit<ResolveConflictInput, "repoId"> & { projectPath?: string }
  ): Promise<ResolveConflictResult> {
    const identity = this.repoResolver.resolve(params.projectPath);
    this.lastTouchedIdentity = identity;
    const adapter = this.storagePool.getAdapter(identity);
    const auditTimestamp = new Date().toISOString();

    if (params.resolution === "keep_winner") {
      if (!params.winningId) {
        throw new Error("winning_id is required when resolution is 'keep_winner'.");
      }
      const losingFiltered = params.losingIds.filter((id) => id !== params.winningId);
      const changed = adapter.transitionStatuses(losingFiltered, "superseded", {
        supersededBy: params.winningId,
        clearConflictFlag: true,
        reason: params.reason ?? "Resolved conflict in favor of winning_id",
      });
      adapter.clearConflictFlag(
        params.winningId,
        params.reason ?? "Confirmed as authoritative winner"
      );
      for (const lid of losingFiltered) {
        adapter.linkMemories(params.winningId, lid, "SUPERSEDES");
      }
      this.hotCache.notifyLocalWrite(identity.repoId, adapter.getDataVersion());

      return {
        repoId: identity.repoId,
        resolvedCount: changed + 1,
        activeId: params.winningId,
        archivedIds: losingFiltered,
        auditTimestamp,
      };
    }

    if (params.resolution === "merge") {
      if (!params.mergedContent || params.mergedContent.trim().length < 3) {
        throw new Error("merged_content is required when resolution is 'merge'.");
      }
      const idsToReplace = [
        ...new Set([...params.losingIds, ...(params.winningId ? [params.winningId] : [])]),
      ];
      const existingRecords = adapter.getMemoriesByIds(idsToReplace);
      const mergedFiles = [...new Set(existingRecords.flatMap((r) => r.filePaths))];
      const mergedSymbols = [...new Set(existingRecords.flatMap((r) => r.symbols))];

      const storeRes = await this.storeBatch({
        projectPath: params.projectPath,
        entries: [
          {
            content: params.mergedContent,
            tier: params.mergedTier ?? "semantic",
            topicKey: params.mergedTopicKey ?? existingRecords.find((r) => r.topicKey)?.topicKey ?? undefined,
            filePaths: mergedFiles,
            symbols: mergedSymbols,
            sourceAuthority: "user_explicit",
            supersedesIds: idsToReplace,
          },
        ],
      });

      const newId = storeRes.stored[0]?.id ?? null;
      return {
        repoId: identity.repoId,
        resolvedCount: idsToReplace.length,
        activeId: newId,
        archivedIds: idsToReplace,
        auditTimestamp,
      };
    }

    // invalidate_all
    const allIds = [
      ...new Set([...params.losingIds, ...(params.winningId ? [params.winningId] : [])]),
    ];
    const changed = adapter.transitionStatuses(allIds, "invalidated", {
      clearConflictFlag: true,
      reason: params.reason ?? "Explicitly invalidated via memory_resolve_conflict",
    });
    this.hotCache.notifyLocalWrite(identity.repoId, adapter.getDataVersion());

    return {
      repoId: identity.repoId,
      resolvedCount: changed,
      activeId: null,
      archivedIds: allIds,
      auditTimestamp,
    };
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
    this.lastTouchedIdentity = identity;
    const adapter = this.storagePool.getAdapter(identity);

    return runPruneAndMaintenanceStage(adapter, this.embeddingProvider, this.hotCache, {
      strategy: params.strategy,
      dryRun: params.dryRun,
      backfillLimit: 30,
    });
  }

  /**
   * Returns comprehensive health, isolation, cache, and embedding diagnostics for active repo.
   */
  public getStatus(projectPath?: string): RepoStatusReport {
    const identity = this.repoResolver.resolve(projectPath);
    this.lastTouchedIdentity = identity;
    const adapter = this.storagePool.getAdapter(identity);
    const stats = adapter.getStats();
    this.hotCache.syncDataVersion(identity.repoId, stats.dataVersion);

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
      },
    };
  }

  /**
   * Builds a compact (< 600 tokens) overview for MCP resource `memory://current/overview`.
   */
  public getOverviewSnapshot(projectPath?: string): {
    repoId: string;
    canonicalRoot: string;
    proceduralRules: MemoryRecord[];
    semanticHighlights: MemoryRecord[];
    workingFocus: MemoryRecord[];
  } {
    const identity = this.repoResolver.resolve(projectPath);
    const adapter = this.storagePool.getAdapter(identity);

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
  }

  /**
   * Lists unresolved flagged conflicts for MCP resource `memory://current/conflicts`.
   */
  public getUnresolvedConflicts(projectPath?: string): {
    repoId: string;
    conflicts: MemoryRecord[];
  } {
    const identity = this.repoResolver.resolve(projectPath);
    const adapter = this.storagePool.getAdapter(identity);
    return {
      repoId: identity.repoId,
      conflicts: adapter.listMemories({
        statuses: ["active"],
        conflictOnly: true,
        limit: 25,
      }),
    };
  }

  public async shutdown(): Promise<void> {
    await this.embeddingProvider.dispose();
    this.storagePool.closeAll();
  }

  private bumpWriteCounterAndMaybePrune(identity: ResolvedRepoIdentity, addedCount: number): void {
    const nextCount = (this.writeCounters.get(identity.repoId) ?? 0) + addedCount;

    // Also opportunistically backfill a small batch if ONNX is already warm
    if (
      nextCount < this.config.autoPruneWriteInterval &&
      this.embeddingProvider.isReady() &&
      !this.maintenanceInFlight.has(identity.repoId)
    ) {
      this.writeCounters.set(identity.repoId, nextCount);
      return;
    }

    if (nextCount < this.config.autoPruneWriteInterval) {
      this.writeCounters.set(identity.repoId, nextCount);
      return;
    }

    this.writeCounters.set(identity.repoId, 0);
    if (this.maintenanceInFlight.has(identity.repoId)) return;

    this.maintenanceInFlight.add(identity.repoId);
    setImmediate(() => {
      const adapter = this.storagePool.getAdapter(identity);
      void runPruneAndMaintenanceStage(adapter, this.embeddingProvider, this.hotCache, {
        strategy: "standard",
        dryRun: false,
        backfillLimit: 10,
      })
        .catch((err) => {
          logger.debug(`Throttled maintenance failed for '${identity.repoId}'`, err);
        })
        .finally(() => {
          this.maintenanceInFlight.delete(identity.repoId);
        });
    });
  }

  private scheduleBackgroundBackfill(): void {
    const identity = this.lastTouchedIdentity;
    if (!identity || this.maintenanceInFlight.has(identity.repoId)) return;

    this.maintenanceInFlight.add(identity.repoId);
    setImmediate(() => {
      const adapter = this.storagePool.getAdapter(identity);
      void backfillPendingEmbeddings(adapter, this.embeddingProvider, 15)
        .then((count) => {
          if (count > 0) {
            this.hotCache.notifyLocalWrite(identity.repoId, adapter.getDataVersion());
            logger.info(`Backfilled ${count} pending vector embeddings for '${identity.repoId}'.`);
          }
        })
        .catch((err) => {
          logger.debug("Background embedding backfill error", err);
        })
        .finally(() => {
          this.maintenanceInFlight.delete(identity.repoId);
        });
    });
  }
}
