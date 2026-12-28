import { z } from "zod";

export const MemoryTierSchema = z.enum(["working", "episodic", "semantic", "procedural"]);

export const SourceAuthoritySchema = z.enum([
  "user_explicit",
  "verified_code",
  "agent_inferred",
]);

export const MemoryEntryInputSchema = z.object({
  content: z
    .string()
    .min(3)
    .max(4000)
    .describe(
      "IMPORTANT: Always write this memory fact in concise technical English (target <= 180 tokens) regardless of user chat language, because the default local embedding model (all-MiniLM-L6-v2, 256-token window) is optimized for English technical retrieval."
    ),
  tier: MemoryTierSchema.describe(
    "Memory layer: 'working' (active session task/plan), 'episodic' (bug root-cause, failed attempt, temporary fix), 'semantic' (stable architecture, module contract, design decision), or 'procedural' (coding convention, project rule, workflow guardrail)."
  ),
  topic_key: z
    .string()
    .max(120)
    .optional()
    .describe(
      "Canonical lowercase dot-key in English (e.g. 'db.driver', 'auth.jwt_rotation', 'build.bundler'). Storing a new entry with an existing topic_key automatically supersedes outdated plans on that topic."
    ),
  file_paths: z
    .array(z.string().max(260))
    .max(25)
    .optional()
    .describe("Relative repository file paths associated with this memory (e.g. ['src/server.ts'])."),
  symbols: z
    .array(z.string().max(120))
    .max(25)
    .optional()
    .describe("Code identifiers, class/function names, or error codes (e.g. ['SqliteStorageAdapter', 'ERR_SQLITE_BUSY'])."),
  tags: z
    .array(z.string().max(64))
    .max(15)
    .optional()
    .describe("Short English classification tags."),
  source_authority: SourceAuthoritySchema.default("agent_inferred").describe(
    "Authority level: 'user_explicit' (stated/approved by user), 'verified_code' (confirmed in source/tests), or 'agent_inferred'."
  ),
  supersedes_ids: z
    .array(z.string())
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

export const MemoryStoreToolSchema = {
  project_path: z
    .string()
    .optional()
    .describe("Absolute path to the active project/repository root for strict memory isolation."),
  session_id: z
    .string()
    .max(120)
    .optional()
    .describe("Optional current coding session identifier."),
  entries: z
    .array(MemoryEntryInputSchema)
    .min(1)
    .max(20)
    .describe("Batch of 1-20 structured technical English memory entries to ingest atomically."),
};

export const MemoryRetrieveToolSchema = {
  query: z
    .string()
    .min(2)
    .max(1000)
    .describe(
      "IMPORTANT: Formulate the search query in concise technical English keywords/phrases (regardless of user chat language) to align with the English vector & BM25 index."
    ),
  project_path: z
    .string()
    .optional()
    .describe("Absolute path to the active project/repository root."),
  active_files: z
    .array(z.string().max(260))
    .max(20)
    .optional()
    .describe("Relative paths of files currently being viewed or edited for 1-hop graph boosting and procedural rule matching."),
  tiers: z
    .array(MemoryTierSchema)
    .optional()
    .describe("Optional subset of memory tiers to search (defaults to all active tiers)."),
  max_tokens: z
    .number()
    .int()
    .min(100)
    .max(8000)
    .default(1200)
    .describe("Strict upper token budget for returned memories (default: 1200). Output never exceeds this budget."),
  include_history: z
    .boolean()
    .default(false)
    .describe("Set true only when auditing superseded/archived project decisions."),
  session_id: z
    .string()
    .max(120)
    .optional()
    .describe("Optional session ID to prioritize current working memory."),
};

export const MemoryResolveConflictToolSchema = {
  project_path: z
    .string()
    .optional()
    .describe("Absolute path to the active project/repository root."),
  winning_id: z
    .string()
    .optional()
    .describe("ID of the memory to keep active (required when resolution is 'keep_winner')."),
  losing_ids: z
    .array(z.string())
    .min(1)
    .max(30)
    .describe("IDs of conflicting or outdated memories to mark as superseded/invalidated."),
  resolution: z
    .enum(["keep_winner", "merge", "invalidate_all"])
    .describe("Conflict resolution action: keep winning_id, merge into a new English entry, or invalidate all listed IDs."),
  merged_content: z
    .string()
    .min(3)
    .max(4000)
    .optional()
    .describe(
      "Required when resolution is 'merge'. Write the reconciled fact in concise technical English (<= 180 tokens)."
    ),
  merged_tier: MemoryTierSchema.optional().describe(
    "Tier for the newly merged memory (defaults to 'semantic')."
  ),
  merged_topic_key: z
    .string()
    .max(120)
    .optional()
    .describe("Optional canonical topic_key for the merged memory."),
  reason: z
    .string()
    .max(500)
    .optional()
    .describe("Brief English audit note explaining why the plan or architecture changed."),
};

export const MemoryPruneToolSchema = {
  project_path: z
    .string()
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
  project_path: z
    .string()
    .optional()
    .describe("Absolute path to the active project/repository root."),
};
