import type { IEmbeddingProvider } from "../embeddings/interface.js";
import type { HotMemoryCache } from "../storage/hot-cache.js";
import type { IMemoryStorageAdapter } from "../storage/interfaces.js";
import type { PruneResult, PruneStrategy } from "../types/memory.js";

/**
 * Stage 5: Incremental Vector Backfill, Active Pruning (TTL & Decay), Deduplication,
 * and Episodic-to-Semantic Consolidation Discovery.
 */
export async function runPruneAndMaintenanceStage(
  adapter: IMemoryStorageAdapter,
  embeddingProvider: IEmbeddingProvider,
  hotCache: HotMemoryCache,
  options: {
    strategy: PruneStrategy;
    dryRun: boolean;
    backfillLimit?: number;
  }
): Promise<PruneResult> {
  const { expiredArchived, duplicatesMerged, decayedArchived } =
    adapter.pruneMetadata(options.strategy === "aggressive", options.dryRun);
  if (!options.dryRun && (expiredArchived || duplicatesMerged || decayedArchived)) {
    hotCache.invalidateRepo(adapter.repoId);
  }

  // Incremental embedding backfill when ONNX model is warm in RAM
  let pendingEmbeddingsBackfilled = 0;
  if (!options.dryRun && embeddingProvider.isReady()) {
    pendingEmbeddingsBackfilled = await backfillPendingEmbeddings(
      adapter,
      embeddingProvider,
      options.backfillLimit ?? 15,
      hotCache
    );
  }

  // Identify dense episodic clusters ready for semantic consolidation
  const consolidationCandidates =
    options.strategy === "prepare_consolidation" || options.strategy === "aggressive"
      ? adapter.findEpisodicConsolidationClusters(3)
      : [];

  return {
    repoId: adapter.repoId,
    dryRun: options.dryRun,
    strategy: options.strategy,
    expiredArchived,
    duplicatesMerged,
    decayedArchived,
    pendingEmbeddingsBackfilled,
    consolidationCandidates,
  };
}

/**
 * Incrementally embeds active records whose vectors were deferred while ONNX loaded in background.
 */
export async function backfillPendingEmbeddings(
  adapter: IMemoryStorageAdapter,
  embeddingProvider: IEmbeddingProvider,
  maxItems = 10,
  hotCache?: HotMemoryCache
): Promise<number> {
  if (!embeddingProvider.isReady()) return 0;
  const pending = adapter.listPendingEmbeddings(maxItems);
  if (pending.length === 0) return 0;

  let completed = 0;
  for (const record of pending) {
    const vec = await embeddingProvider.tryEmbedNonBlocking(record.content);
    if (!vec) break;
    if (adapter.updateEmbedding(record.id, vec)) {
      hotCache?.invalidateRepo(adapter.repoId);
      completed++;
    }
  }
  return completed;
}
