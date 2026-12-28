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
  const now = new Date();
  const nowIso = now.toISOString();

  // 1. Archive expired TTL records (working & episodic)
  const expiredArchived = adapter.archiveExpiredMemories(nowIso, options.dryRun);

  // 2. Deduplicate identical active hashes
  const duplicatesMerged = adapter.deduplicateActiveMemories(options.dryRun);

  // 3. Decay pruning for stale, rarely accessed episodic entries
  let decayedArchived = 0;
  if (options.strategy === "aggressive") {
    const fourteenDaysAgo = new Date(now.getTime() - 14 * 24 * 3_600_000).toISOString();
    decayedArchived = adapter.archiveDecayedEpisodicMemories(fourteenDaysAgo, 1, options.dryRun);
  }

  // 4. Incremental embedding backfill when ONNX model is warm in RAM
  let pendingEmbeddingsBackfilled = 0;
  if (!options.dryRun && embeddingProvider.isReady()) {
    pendingEmbeddingsBackfilled = await backfillPendingEmbeddings(
      adapter,
      embeddingProvider,
      options.backfillLimit ?? 15
    );
  }

  // 5. Identify dense episodic clusters ready for semantic consolidation
  const consolidationCandidates =
    options.strategy === "prepare_consolidation" || options.strategy === "aggressive"
      ? adapter.findEpisodicConsolidationClusters(3)
      : [];

  if (
    !options.dryRun &&
    (expiredArchived > 0 ||
      duplicatesMerged > 0 ||
      decayedArchived > 0 ||
      pendingEmbeddingsBackfilled > 0)
  ) {
    hotCache.notifyLocalWrite(adapter.repoId, adapter.getDataVersion());
  }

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
  maxItems = 10
): Promise<number> {
  if (!embeddingProvider.isReady()) return 0;
  const pending = adapter.listPendingEmbeddings(maxItems);
  if (pending.length === 0) return 0;

  let completed = 0;
  for (const record of pending) {
    const vec = await embeddingProvider.tryEmbedNonBlocking(record.content);
    if (!vec) break;
    adapter.updateEmbedding(record.id, vec);
    completed++;
  }
  return completed;
}
