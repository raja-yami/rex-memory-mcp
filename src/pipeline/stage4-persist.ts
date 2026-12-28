import crypto from "node:crypto";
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
 * Stage 4: Persist one entry within the caller’s synchronous batch.
 */
export function persistMemoryStage(
  candidate: ClassifiedMemoryCandidate,
  conflictResult: ConflictAnalysisResult,
  vector: Float32Array | null,
  adapter: IMemoryStorageAdapter
): Stage4PersistOutcome {
  if (conflictResult.exactDuplicateOfId) {
    adapter.touchMemoryAccess([conflictResult.exactDuplicateOfId], candidate.timestamp);
    const [existing] = adapter.getMemoriesByIds([conflictResult.exactDuplicateOfId]);
    if (!existing) throw new Error("Duplicate disappeared during store");

    return {
      receipt: {
        id: conflictResult.exactDuplicateOfId,
        tier: candidate.tier,
        action: "deduplicated",
        supersededIds: [],
        embeddingStatus: existing.embeddingStatus,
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

export function generateMemoryId(): string {
  const tsPart = Date.now().toString(36);
  const randPart = crypto.randomBytes(4).toString("hex");
  return `mem_${tsPart}_${randPart}`;
}
