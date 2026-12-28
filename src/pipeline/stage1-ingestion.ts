import crypto from "node:crypto";
import { extractCodeEntities } from "../core/code-extractor.js";
import { estimateTokens } from "../core/token-budget.js";
import type { IngestedMemoryEvent, MemoryInputEntry } from "../types/memory.js";

export interface IngestionContext {
  repoId: string;
  canonicalRoot: string;
  sessionId?: string;
  timestamp?: string;
}

/**
 * Stage 1: Event Ingestion, Normalization, Content-Hash Fingerprinting & Code Entity Extraction.
 */
export function ingestMemoryEntry(
  entry: MemoryInputEntry,
  ctx: IngestionContext
): IngestedMemoryEvent {
  const timestamp = ctx.timestamp ?? new Date().toISOString();
  const normalizedContent = normalizeContentText(entry.content);
  const normalizedTopicKey = entry.topicKey ? normalizeTopicKey(entry.topicKey) : undefined;

  // Deterministic content hash scoped by tier + normalized text for zero-cost deduplication
  const contentHash = crypto
    .createHash("sha256")
    .update(`${entry.tier}::${normalizedContent.toLowerCase()}`, "utf8")
    .digest("hex");

  const extracted = extractCodeEntities(
    normalizedContent,
    entry.filePaths ?? [],
    entry.symbols ?? [],
    ctx.canonicalRoot
  );

  const normalizedTags = [
    ...new Set(
      (entry.tags ?? [])
        .map((t) => t.trim().toLowerCase())
        .filter((t) => t.length > 0)
    ),
  ].slice(0, 15);

  return {
    repoId: ctx.repoId,
    sessionId: ctx.sessionId,
    timestamp,
    rawContent: entry.content,
    normalizedContent,
    contentHash,
    estimatedTokens: estimateTokens(normalizedContent),
    tier: entry.tier,
    topicKey: normalizedTopicKey,
    filePaths: extracted.filePaths,
    symbols: extracted.symbols,
    errorCodes: extracted.errorCodes,
    tags: normalizedTags,
    sourceAuthority: entry.sourceAuthority ?? "agent_inferred",
    supersedesIds: [...new Set((entry.supersedesIds ?? []).map((s) => s.trim()).filter(Boolean))],
    ttlHours: entry.ttlHours,
  };
}

function normalizeContentText(raw: string): string {
  return raw
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function normalizeTopicKey(raw: string): string | undefined {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_")
    .replace(/[^a-z0-9._/-]/g, "");
  return cleaned.length > 0 ? cleaned : undefined;
}
