import crypto from "node:crypto";
import type { HotMemoryCache } from "../storage/hot-cache.js";
import type { IMemoryStorageAdapter } from "../storage/interfaces.js";
import type {
  ClassifiedMemoryCandidate,
  ConflictAnalysisResult,
  StoredEntryReceipt,
} from "../types/memory.js";

export interface Stage4PersistOutcome {
  receipt: StoredEntryReceipt;
  flaggedConflicts: Array<{
    newId: string;
    existingId: string;
    similarity: number;
    reason: string;
  }>;
}

/**
 * Stage 4: Atomic Multi-Layer Persistence & Hot Cache Synchronization.
 */
export function persistMemoryStage(
  candidate: ClassifiedMemoryCandidate,
  conflictResult: ConflictAnalysisResult,
  vector: Float32Array | null,
  adapter: IMemoryStorageAdapter,
  hotCache: HotMemoryCache
): Stage4PersistOutcome {
  if (conflictResult.exactDuplicateOfId) {
    adapter.touchMemoryAccess([conflictResult.exactDuplicateOfId], candidate.timestamp);
    hotCache.notifyLocalWrite(adapter.repoId, adapter.getDataVersion());

    return {
      receipt: {
        id: conflictResult.exactDuplicateOfId,
        tier: candidate.tier,
        action: "deduplicated",
        supersededIds: [],
        embeddingStatus: vector ? "ready" : "pending",
      },
      flaggedConflicts: [],
    };
  }

  const id = generateMemoryId();
  const conflictIds = conflictResult.ambiguousConflicts.map((c) => c.existingMemoryId);

  const persisted = adapter.persistAtomic({
    id,
    candidate,
    vector,
    supersedeIds: conflictResult.idsToAutoSupersede,
    conflictWithIds: conflictIds,
  });

  // Synchronize Hot LRU Cache with post-commit SQLite data_version
  hotCache.notifyLocalWrite(adapter.repoId, adapter.getDataVersion());

  const action =
    conflictResult.idsToAutoSupersede.length > 0 ? "superseded_existing" : "inserted";

  return {
    receipt: {
      id: persisted.id,
      tier: persisted.tier,
      action,
      supersededIds: conflictResult.idsToAutoSupersede,
      embeddingStatus: persisted.embeddingStatus,
    },
    flaggedConflicts: conflictResult.ambiguousConflicts.map((c) => ({
      newId: persisted.id,
      existingId: c.existingMemoryId,
      similarity: c.similarity,
      reason: c.reason,
    })),
  };
}

function generateMemoryId(): string {
  const tsPart = Date.now().toString(36);
  const randPart = crypto.randomBytes(4).toString("hex");
  return `mem_${tsPart}_${randPart}`;
}
