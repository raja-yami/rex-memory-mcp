import type {
  ClassifiedMemoryCandidate,
  IngestedMemoryEvent,
  MemoryTier,
  SourceAuthority,
} from "../types/memory.js";

const DEFAULT_TTL_HOURS: Record<MemoryTier, number | null> = {
  working: 24, // Active session context expires after 24h unless refreshed
  episodic: 24 * 21, // Debug/error logs decay over 21 days unless consolidated
  semantic: null, // Stable architecture facts persist until explicitly/implicitly superseded
  procedural: null, // Project rules and coding conventions persist until superseded
};

const AUTHORITY_BASE_VALIDITY: Record<SourceAuthority, number> = {
  user_explicit: 1.0,
  verified_code: 0.95,
  agent_inferred: 0.85,
};

/**
 * Stage 2: 4-Layer Memory Classification Validation, Initial Validity Scoring & Lifecycle Policy.
 */
export function classifyMemoryEvent(event: IngestedMemoryEvent): ClassifiedMemoryCandidate {
  const effectiveTier = refineTierHeuristic(event);
  const ttlHours = event.ttlHours ?? DEFAULT_TTL_HOURS[effectiveTier];

  let expiresAt: string | null = null;
  if (ttlHours !== null && ttlHours > 0) {
    const baseMs = Date.parse(event.timestamp) || Date.now();
    expiresAt = new Date(baseMs + ttlHours * 3_600_000).toISOString();
  }

  const validityScore = AUTHORITY_BASE_VALIDITY[event.sourceAuthority];

  return {
    ...event,
    tier: effectiveTier,
    validityScore,
    expiresAt,
    requiresEmbedding: true,
  };
}

/**
 * Respects structured tier chosen by the host agent while upgrading obvious error-trace
 * working notes if misclassified.
 */
function refineTierHeuristic(event: IngestedMemoryEvent): MemoryTier {
  if (event.tier) return event.tier;
  if (event.errorCodes.length > 0) return "episodic";
  return "semantic";
}
