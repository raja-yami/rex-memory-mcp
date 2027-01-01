import { z } from "zod";

const SafeText = z.string().regex(/^[^\u0000]*$/, "Null bytes are not allowed.");
const ProjectPath = SafeText.trim().min(1).max(4096);
const MemoryId = z.string().max(96).regex(/^mem_[a-zA-Z0-9_-]+$/, "Invalid memory ID.");
const FilePath = SafeText.trim().min(1).max(260).refine(
  (value) => !value.split(/[\\/]/).includes(".."),
  "Parent path segments are not allowed."
);

export const MemoryTierSchema = z.enum(["working", "episodic", "semantic", "procedural"]);

export const SourceAuthoritySchema = z.enum([
  "user_explicit",
  "verified_code",
  "agent_inferred",
]);

export const MemoryEntryInputSchema = z.object({
  content: SafeText.trim()
    .min(3)
    .max(4000)
    .describe(
      "IMPORTANT: Always write this memory fact in concise technical English (target <= 180 tokens) regardless of user chat language, because the default local embedding model (all-MiniLM-L6-v2, 256-token window) is optimized for English technical retrieval."
    ),
  tier: MemoryTierSchema.describe(
    "Memory layer: 'working' (active session task/plan), 'episodic' (bug root-cause, failed attempt, temporary fix), 'semantic' (stable architecture, module contract, design decision), or 'procedural' (coding convention, project rule, workflow guardrail)."
  ),
  topic_key: SafeText
    .max(120)
    .optional()
    .describe(
      "Canonical lowercase dot-key in English (e.g. 'db.driver', 'auth.jwt_rotation', 'build.bundler'). Storing a new entry with an existing topic_key automatically supersedes outdated plans on that topic."
    ),
  file_paths: z
    .array(FilePath)
    .max(25)
    .optional()
    .describe("Relative repository file paths associated with this memory (e.g. ['src/server.ts'])."),
  symbols: z
    .array(SafeText.max(120))
    .max(25)
    .optional()
    .describe("Code identifiers, class/function names, or error codes (e.g. ['SqliteStorageAdapter', 'ERR_SQLITE_BUSY'])."),
  tags: z
    .array(SafeText.max(64))
    .max(15)
    .optional()
    .describe("Short English classification tags."),
  source_authority: SourceAuthoritySchema.default("agent_inferred").describe(
    "Authority level: 'user_explicit' (stated/approved by user), 'verified_code' (confirmed in source/tests), or 'agent_inferred'."
  ),
  supersedes_ids: z
    .array(MemoryId)
    .max(20)
    .optional()
    .describe("Explicit IDs of older memories invalidated or replaced by this entry."),
  ttl_hours: z
    .number()
    .positive()
    .max(8760)
    .optional()
    .describe("Optional time-to-live in hours (defaults applied automatically per tier if omitted)."),
});

function storeSchema(entry: typeof MemoryEntryInputSchema, batchDescription: string) {
  return {
    project_path: ProjectPath
      .optional()
      .describe("Absolute path to the active project/repository root for strict memory isolation."),
    session_id: SafeText
      .max(120)
      .optional()
      .describe("Optional current coding session identifier."),
    entries: z
      .array(entry.extend({
        // Accepted in both modes for optional screening. Never persisted.
        topic: z.string().optional(),
        reasoning: z.string().optional(),
      }))
      .min(1)
      .max(20)
      .describe(batchDescription),
  };
}

export const MemoryStoreToolSchema = storeSchema(
  MemoryEntryInputSchema, "Batch of 1-20 structured technical English memory entries to ingest atomically."
);

export const MemoryRetrieveToolSchema = {
  query: SafeText.trim()
    .min(2)
    .max(1000)
    .describe(
      "IMPORTANT: Formulate the search query in concise technical English keywords/phrases (regardless of user chat language) to align with the English vector & BM25 index."
    ),
  project_path: ProjectPath
    .optional()
    .describe("Absolute path to the active project/repository root."),
  active_files: z
    .array(FilePath)
    .max(20)
    .optional()
    .describe("Relative paths of files currently being viewed or edited for 1-hop graph boosting and procedural rule matching."),
  tiers: z
    .array(MemoryTierSchema)
    .min(1)
    .max(4)
    .refine((tiers) => new Set(tiers).size === tiers.length, "Tiers must be unique.")
    .optional()
    .describe("Optional subset of memory tiers to search (defaults to all active tiers)."),
  max_tokens: z
    .number()
    .int()
    .min(100)
    .max(8000)
    .default(1200)
    .describe("Estimated token limit for the complete JSON response (default: 1200). File and symbol lists may be shortened."),
  include_history: z
    .boolean()
    .default(false)
    .describe("Set true only when auditing superseded/archived project decisions."),
  session_id: SafeText
    .max(120)
    .optional()
    .describe("Optional session ID to prioritize current working memory."),
};

export const MemoryResolveConflictToolSchema = {
  project_path: ProjectPath
    .optional()
    .describe("Absolute path to the active project/repository root."),
  winning_id: MemoryId
    .optional()
    .describe("ID of the memory to keep active (required when resolution is 'keep_winner')."),
  losing_ids: z
    .array(MemoryId)
    .min(1)
    .max(30)
    .describe("IDs of conflicting or outdated memories to mark as superseded/invalidated."),
  resolution: z
    .enum(["keep_winner", "merge", "invalidate_all"])
    .describe("Conflict resolution action: keep winning_id, merge into a new English entry, or invalidate all listed IDs."),
  merged_content: SafeText.trim()
    .min(3)
    .max(4000)
    .optional()
    .describe(
      "Required when resolution is 'merge'. Write the reconciled fact in concise technical English (<= 180 tokens)."
    ),
  merged_tier: MemoryTierSchema.optional().describe(
    "Tier for the newly merged memory (defaults to 'semantic')."
  ),
  merged_topic_key: SafeText
    .max(120)
    .optional()
    .describe("Optional canonical topic_key for the merged memory."),
  reason: SafeText
    .max(500)
    .optional()
    .describe("Brief English audit note explaining why the plan or architecture changed."),
};

export const MemoryPruneToolSchema = {
  project_path: ProjectPath
    .optional()
    .describe("Absolute path to the active project/repository root."),
  strategy: z
    .enum(["standard", "aggressive", "prepare_consolidation"])
    .default("standard")
    .describe(
      "'standard' archives expired TTLs & exact duplicates and backfills pending vectors; 'aggressive' also archives stale low-access episodic entries; 'prepare_consolidation' returns episodic clusters ready to be summarized into semantic memory."
    ),
  dry_run: z
    .boolean()
    .default(false)
    .describe("Preview pruning and consolidation counts without mutating storage."),
};

export const MemoryStatusToolSchema = {
  project_path: ProjectPath
    .optional()
    .describe("Absolute path to the active project/repository root."),
  check_links: z
    .boolean()
    .default(false)
    .describe(
      "Opt-in read-only file-link check (default: false). Inspects up to 500 unique original-case file_paths across active memories under canonicalRoot without following symlinks and adds advisory linkHealth { checked, missing, truncated, uncheckedCount }."
    ),
  check_integrity: z
    .boolean()
    .default(false)
    .describe(
      "Opt-in read-only database integrity check (default: false). Validates SQLite B-tree integrity_check, foreign keys, FTS5 row/content sync, and orphan entity/edge/superseded_by links, adding integrity { ok, sqliteIntegrity, foreignKeys, ftsIndex, orphans }."
    ),
};

export function languageSchemas(multilingual: boolean) {
  if (!multilingual) return { MemoryStoreToolSchema, MemoryRetrieveToolSchema, MemoryResolveConflictToolSchema };
  const entry = MemoryEntryInputSchema.shape;
  const conflict = MemoryResolveConflictToolSchema;
  return {
    MemoryStoreToolSchema: storeSchema(MemoryEntryInputSchema.extend({
      content: entry.content.describe("Concise fact in Indonesian, English or mixed language (target <= 180 tokens)."),
      tags: entry.tags.describe("Short classification tags."),
      topic_key: entry.topic_key.describe("Canonical lowercase dot-key, e.g. db.driver. Reuse it to supersede outdated plans."),
    }), "Batch of 1-20 project memories to ingest atomically."),
    MemoryRetrieveToolSchema: {
      ...MemoryRetrieveToolSchema,
      query: MemoryRetrieveToolSchema.query.describe("Concise search in Indonesian, English or mixed language."),
    },
    MemoryResolveConflictToolSchema: {
      ...conflict,
      resolution: conflict.resolution.describe("Keep winning_id, merge into a new entry, or invalidate all listed IDs."),
      merged_content: conflict.merged_content.describe("Required for merge. Reconciled fact in Indonesian, English or mixed language (<= 180 tokens)."),
      reason: conflict.reason.describe("Brief audit note explaining the change."),
    },
  };
}
