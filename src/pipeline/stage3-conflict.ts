import type { IMemoryStorageAdapter } from "../storage/interfaces.js";
import { AUTHORITY_RANK } from "../types/memory.js";
import type {
  ClassifiedMemoryCandidate,
  ConflictAnalysisResult,
  DetectedConflict,
  MemoryRecord,
} from "../types/memory.js";

/**
 * Stage 3: Conflict Resolution & Dynamic Validity Analysis.
 *
 * Keeps project memory accurate as plans evolve mid-development without using a heavy local LLM:
 * 1. Exact content_hash deduplication under the batch writer lock.
 * 2. Explicit `supersedesIds` propagation.
 * 3. Deterministic `topicKey` superseding (guarded by `sourceAuthority` hierarchy).
 * 4. High vector similarity + file/symbol overlap conflict detection.
 */
export function analyzeMemoryConflicts(
  candidate: ClassifiedMemoryCandidate,
  candidateVector: Float32Array | null,
  adapter: IMemoryStorageAdapter
): ConflictAnalysisResult {
  // Explicit targets must also be valid when the content is a duplicate.
  adapter.validateSupersedeTargets(candidate.supersedesIds, candidate.sourceAuthority);

  // 1. Exact duplicate check
  const exactDup = adapter.findByContentHash(candidate.contentHash);
  if (exactDup) {
    if (candidate.supersedesIds.length) {
      throw new Error("Duplicate content with supersedes_ids: use memory_resolve_conflict to merge.");
    }
    return {
      exactDuplicateOfId: exactDup.id,
      idsToAutoSupersede: [],
      ambiguousConflicts: [],
    };
  }

  const supersedeSet = new Set<string>(candidate.supersedesIds);
  const ambiguousConflicts: DetectedConflict[] = [];
  const candidateRank = AUTHORITY_RANK[candidate.sourceAuthority];

  // 2. Canonical topic_key replacement check
  // Note: Episodic memories represent chronological debugging events/attempts on a topic
  // and must accumulate for consolidation rather than auto-superseding earlier episodes.
  if (candidate.topicKey && candidate.tier !== "episodic") {
    const sameTopicRecords = adapter.findActiveByTopicKey(candidate.topicKey);
    for (const existing of sameTopicRecords) {
      if (supersedeSet.has(existing.id)) continue;

      const existingRank = AUTHORITY_RANK[existing.sourceAuthority];
      if (candidateRank >= existingRank) {
        // Newer fact with equal or higher authority cleanly supersedes the old plan on this topic
        supersedeSet.add(existing.id);
      } else {
        // Protect user_explicit / verified_code facts from accidental overwrite by agent_inferred notes
        ambiguousConflicts.push({
          existingMemoryId: existing.id,
          existingContent: existing.content,
          existingTopicKey: existing.topicKey,
          existingAuthority: existing.sourceAuthority,
          similarity: 1.0,
          sharedFiles: computeOverlap(candidate.filePaths, existing.filePaths),
          reason: "authority_mismatch",
          autoSuperseded: false,
        });
      }
    }
  }

  // 3. Semantic vector similarity + entity/file overlap check (primarily for semantic & procedural tiers)
  if (
    candidateVector &&
    (candidate.tier === "semantic" || candidate.tier === "procedural")
  ) {
    const vectorHits = adapter.searchVector(candidateVector, {
      limit: 6,
      tiers: ["semantic", "procedural"],
      includeHistory: false,
    });

    if (vectorHits.length > 0) {
      const hitRecords = adapter.getMemoriesByIds(vectorHits.map((h) => h.memoryId));
      const recordMap = new Map<string, MemoryRecord>(hitRecords.map((r) => [r.id, r]));

      for (const hit of vectorHits) {
        if (supersedeSet.has(hit.memoryId)) continue;
        if (ambiguousConflicts.some((c) => c.existingMemoryId === hit.memoryId)) continue;

        const existing = recordMap.get(hit.memoryId);
        if (!existing) continue;

        const sharedFiles = computeOverlap(candidate.filePaths, existing.filePaths);
        const sharedSymbols = computeOverlap(candidate.symbols, existing.symbols);
        const hasEntityOverlap = sharedFiles.length > 0 || sharedSymbols.length > 0;

        if (hit.similarity >= 0.94 && hasEntityOverlap && candidateRank >= AUTHORITY_RANK[existing.sourceAuthority]) {
          // Near-identical updated statement touching the same file/symbol
          supersedeSet.add(existing.id);
        } else if (hit.similarity >= 0.82 && hasEntityOverlap) {
          ambiguousConflicts.push({
            existingMemoryId: existing.id,
            existingContent: existing.content,
            existingTopicKey: existing.topicKey,
            existingAuthority: existing.sourceAuthority,
            similarity: Number(hit.similarity.toFixed(4)),
            sharedFiles,
            reason: "high_vector_and_entity_overlap",
            autoSuperseded: false,
          });
        }
      }
    }
  }

  return {
    exactDuplicateOfId: null,
    idsToAutoSupersede: [...supersedeSet],
    ambiguousConflicts,
  };
}

function computeOverlap(listA: readonly string[], listB: readonly string[]): string[] {
  if (listA.length === 0 || listB.length === 0) return [];
  const lowerB = new Set(listB.map((item) => item.toLowerCase()));
  return listA.filter((item) => lowerB.has(item.toLowerCase()));
}
