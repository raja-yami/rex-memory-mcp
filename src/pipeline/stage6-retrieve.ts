import { extractCodeEntities } from "../core/code-extractor.js";
import { embeddingNoticeCandidates } from "../core/index-notice.js";
import { normalizeRelativeFilePath } from "../core/repo-resolver.js";
import { packWithinTokenBudget } from "../core/token-budget.js";
import type { IEmbeddingProvider } from "../embeddings/interface.js";
import type { HotMemoryCache } from "../storage/hot-cache.js";
import type { IMemoryStorageAdapter } from "../storage/interfaces.js";
import type {
  MemoryRecord,
  MemoryTier,
  RetrievalQuery,
  RetrievalResult,
  RetrievedMemoryItem,
  SourceAuthority,
} from "../types/memory.js";

const RRF_K = 60;

const AUTHORITY_WEIGHT: Record<SourceAuthority, number> = {
  user_explicit: 1.0,
  verified_code: 0.96,
  agent_inferred: 0.88,
};

const TIER_HALF_LIFE_DAYS: Record<MemoryTier, number> = {
  working: 1.5,
  episodic: 14,
  semantic: 180,
  procedural: 365,
};

/**
 * Stage 6: Two-Stage Hybrid Retrieval with Strict Token Budgeting.
 *
 * - Stage 1 (Coarse Filter): Per-repo isolation, active-only filter, Reciprocal Rank Fusion
 *   over Dense Vector KNN (`sqlite-vec`) + Sparse BM25 (`FTS5`) + 1-Hop Entity Graph Expansion.
 * - Stage 2 (Precision Re-ranking & Token Knapsack): Composite scoring (RRF relevance +
 *   authority/validity + recency decay + active file affinity + topic diversity), packed
 *   strictly within `query.maxTokens`.
 */
export async function retrieveMemoriesTwoStage(
  query: RetrievalQuery,
  adapter: IMemoryStorageAdapter,
  embeddingProvider: IEmbeddingProvider,
  hotCache: HotMemoryCache,
  canonicalRoot = adapter.canonicalRoot
): Promise<RetrievalResult> {
  const currentDataVersion = adapter.getDataVersion();
  const normalizedActiveFiles = (query.activeFiles ?? [])
    .map((f) => normalizeRelativeFilePath(f, canonicalRoot))
    .filter(Boolean);

  const enableGraph2Hop = query.enableGraph2Hop === true;
  const cacheKey = JSON.stringify({
    q: query.query.trim().toLowerCase(),
    files: normalizedActiveFiles,
    tiers: query.tiers ?? null,
    max: query.maxTokens,
    hist: Boolean(query.includeHistory),
    sess: query.sessionId ?? null,
    embReady: embeddingProvider.isReady(),
    ...(enableGraph2Hop ? { hop2: true } : {}),
  });

  // Keep retries possible and bypass cached responses from before the offline failure.
  const cached = embeddingProvider.offlineLoadFailed
    ? undefined
    : hotCache.getQueryResult(adapter, currentDataVersion, cacheKey);
  if (cached) {
    return cached;
  }

  // Non-blocking vector query: returns null immediately if ONNX is still loading or disabled.
  // Skipped when the configured model does not match the stored vector index.
  const queryVector = adapter.getEmbeddingIndexState().status === "ok"
    ? await embeddingProvider.tryEmbedNonBlocking(query.query, "query")
    : null;
  const retrievalMode: RetrievalResult["retrievalMode"] = queryVector
    ? "hybrid-onnx-bm25"
    : "lexical-bm25-graph";

  // --- STAGE 1: Coarse Candidate Generation ---
  const vectorHits = queryVector
    ? adapter.searchVector(queryVector, {
        limit: 30,
        tiers: query.tiers,
        includeHistory: query.includeHistory,
      })
    : [];

  const lexicalHits = adapter.searchLexical(query.query, {
    limit: 30,
    tiers: query.tiers,
    includeHistory: query.includeHistory,
  });

  const queryEntities = extractCodeEntities(
    query.query,
    normalizedActiveFiles,
    [],
    canonicalRoot
  );
  const graphMemoryIds = adapter.findMemoriesByEntities(
    queryEntities.filePaths,
    queryEntities.symbols,
    query.includeHistory
  );

  // Pull active working & procedural memories so critical session rules aren't missed on broad queries
  const pinnedTiers: MemoryTier[] = (["procedural", "working"] as const).filter(
    (t) => !query.tiers || query.tiers.includes(t)
  );
  const contextualPinned =
    pinnedTiers.length > 0
      ? adapter.listMemories({
          statuses: ["active"],
          tiers: pinnedTiers,
          limit: 15,
        })
      : [];

  const vectorRankMap = new Map<string, { rank: number; similarity: number }>();
  vectorHits.forEach((hit, idx) => {
    vectorRankMap.set(hit.memoryId, { rank: idx + 1, similarity: hit.similarity });
  });

  const lexicalRankMap = new Map<string, { rank: number; bm25: number }>();
  let maxBm25 = 0;
  lexicalHits.forEach((hit, idx) => {
    if (hit.bm25Rank > maxBm25) maxBm25 = hit.bm25Rank;
    lexicalRankMap.set(hit.memoryId, { rank: idx + 1, bm25: hit.bm25Rank });
  });

  const graphIdSet = new Set<string>(graphMemoryIds);
  const twoHopIdSet = new Set<string>();
  const hasEntityAnchors =
    queryEntities.filePaths.length > 0 || queryEntities.symbols.length > 0;
  if (enableGraph2Hop && hasEntityAnchors) {
    const seedIds = graphMemoryIds.slice(0, 8);
    const twoHopIds = adapter.findMemoriesBy2Hop(
      seedIds,
      queryEntities.filePaths,
      queryEntities.symbols,
      { limit: 20, maxHubDegree: 6 }
    );
    for (const id of twoHopIds) {
      if (!graphIdSet.has(id)) {
        twoHopIdSet.add(id);
      }
    }
  }

  const candidateIds = new Set<string>([
    ...vectorRankMap.keys(),
    ...lexicalRankMap.keys(),
    ...graphIdSet,
    ...twoHopIdSet,
    ...contextualPinned.map((m) => m.id),
  ]);

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const allowedTierSet = query.tiers && query.tiers.length > 0 ? new Set(query.tiers) : null;

  const rawRecords = adapter.getMemoriesByIds([...candidateIds]);
  const validCandidates = rawRecords.filter((rec) => {
    if (!query.includeHistory && rec.status !== "active") return false;
    if (allowedTierSet && !allowedTierSet.has(rec.tier)) return false;
    if (rec.status === "active" && rec.expiresAt && rec.expiresAt <= nowIso) return false;
    return true;
  });

  // --- STAGE 2: Precision Re-ranking & Redundancy Suppression ---
  const activeFileLowerSet = new Set(normalizedActiveFiles.map((f) => f.toLowerCase()));
  const queryFileLowerList = queryEntities.filePaths.map((f) => f.toLowerCase());
  const querySymbolLowerSet = new Set(queryEntities.symbols.map((s) => s.toLowerCase()));

  const scoredCandidates = validCandidates.map((rec) => {
    const vInfo = vectorRankMap.get(rec.id);
    const lInfo = lexicalRankMap.get(rec.id);
    const inGraph = graphIdSet.has(rec.id);
    const inTwoHopGraph = twoHopIdSet.has(rec.id);

    // Normalize RRF + relative score magnitude contribution
    let rrfScore = 0;
    if (vInfo) {
      rrfScore += ((RRF_K + 1) / (RRF_K + vInfo.rank)) * 0.55;
      if (vInfo.similarity > 0.5) {
        rrfScore += vInfo.similarity * 0.2;
      }
    }
    if (lInfo) {
      rrfScore += ((RRF_K + 1) / (RRF_K + lInfo.rank)) * 0.55;
      if (maxBm25 > 0) {
        rrfScore += (lInfo.bm25 / maxBm25) * 0.22;
      }
    }

    // Active file, mentioned query file (exact or suffix match), & symbol graph affinity
    let contextBoost = 0;
    const touchesActiveFile = rec.filePaths.some((fp) =>
      activeFileLowerSet.has(fp.toLowerCase())
    );
    const matchesQueryFile =
      queryFileLowerList.length > 0 &&
      rec.filePaths.some((fp) => {
        const lowerFp = fp.toLowerCase();
        return queryFileLowerList.some(
          (qf) => lowerFp === qf || lowerFp.endsWith(`/${qf}`)
        );
      });
    const mentionsQuerySymbol = rec.symbols.some((sym) =>
      querySymbolLowerSet.has(sym.toLowerCase())
    );
    if (touchesActiveFile) contextBoost += 0.24;
    if (matchesQueryFile) contextBoost += 0.16;
    if (mentionsQuerySymbol) contextBoost += 0.14;
    else if (inGraph) contextBoost += 0.08;
    else if (inTwoHopGraph) contextBoost += 0.06;

    // Tier & session alignment boost (kept light so relevance dominates tier bias)
    let tierBoost = 0;
    if (rec.tier === "procedural") {
      tierBoost += 0.02;
    } else if (rec.tier === "semantic") {
      tierBoost += 0.02;
    } else if (rec.tier === "working") {
      tierBoost += query.sessionId && rec.sessionId === query.sessionId ? 0.18 : 0.06;
    }

    // Validity * Authority * Recency decay
    const ageDays = Math.max(0, (nowMs - (Date.parse(rec.updatedAt) || nowMs)) / 86_400_000);
    const halfLife = TIER_HALF_LIFE_DAYS[rec.tier];
    const recencyFactor = Math.exp((-Math.LN2 * ageDays) / halfLife);
    const validityComponent =
      rec.validityScore * AUTHORITY_WEIGHT[rec.sourceAuthority] * (0.7 + 0.3 * recencyFactor);

    // Penalize superseded records (when includeHistory=true) & unresolved conflicts slightly
    let statusPenalty = 0;
    if (rec.status !== "active") statusPenalty -= 0.25;
    if (rec.conflictFlagged) statusPenalty -= 0.05;

    const compositeScore =
      rrfScore * 0.85 + validityComponent * 0.12 + contextBoost + tierBoost + statusPenalty;

    return {
      record: rec,
      rawScore: compositeScore,
    };
  });

  scoredCandidates.sort((a, b) => b.rawScore - a.rawScore);

  // Light topic diversity penalty (MMR-lite) so 4 memories on the same topic don't starve others
  const topicSeenCount = new Map<string, number>();
  const diversified: RetrievedMemoryItem[] = scoredCandidates
    .map(({ record, rawScore }) => {
      let adjusted = rawScore;
      if (record.topicKey) {
        const seen = topicSeenCount.get(record.topicKey) ?? 0;
        if (seen > 0 && !query.includeHistory) {
          adjusted -= seen * 0.05;
        }
        topicSeenCount.set(record.topicKey, seen + 1);
      }

      const item: RetrievedMemoryItem = {
        id: record.id,
        tier: record.tier,
        status: record.status,
        score: Number(Math.max(0, adjusted).toFixed(4)),
        topicKey: record.topicKey,
        content: record.content,
        filePaths: record.filePaths,
        symbols: record.symbols,
        sourceAuthority: record.sourceAuthority,
        updatedAt: record.updatedAt,
        tokenCount: record.tokenCount,
      };

      if (record.conflictFlagged) {
        item.conflictWarning =
          "Flagged with an unresolved conflict; inspect or reconcile via memory_resolve_conflict.";
      }

      return item;
    })
    .sort((a, b) => b.score - a.score);

  // --- Strict Token Budget Packing ---
  const offlineLoadFailed = !queryVector && embeddingProvider.offlineLoadFailed;
  const result = packWithinTokenBudget(diversified, {
    repoId: adapter.repoId,
    maxTokens: query.maxTokens,
    retrievalMode,
    notices: embeddingNoticeCandidates(adapter.getEmbeddingIndexState().status, offlineLoadFailed),
  });

  if (result.items.length > 0) {
    adapter.touchMemoryAccess(result.items.map((i) => i.id));
  }
  const postReadDataVersion = adapter.getDataVersion();
  if (currentDataVersion !== postReadDataVersion) {
    hotCache.invalidateRepo(adapter.repoId);
  } else if (!offlineLoadFailed) {
    const included = new Set(result.items.map((item) => item.id));
    let expiresAt = Infinity;
    for (const record of validCandidates) {
      if (included.has(record.id) && record.status === "active" && record.expiresAt) {
        expiresAt = Math.min(expiresAt, Date.parse(record.expiresAt));
      }
    }
    hotCache.setQueryResult(adapter, postReadDataVersion, cacheKey, result, expiresAt);
  }
  return result;
}
