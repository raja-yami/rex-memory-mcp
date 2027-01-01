/**
 * Embedded SQLite DDL for per-repository isolated storage:
 * - `memories`: Primary 4-tier memory store + validity metadata + Float32 fallback blob
 * - `memories_fts`: FTS5 BM25 lexical index (`unicode61` delimiter-splitting for code paths/topics)
 * - `memories_vec`: `sqlite-vec` (`vec0`) virtual table initialized dynamically when loaded
 * - `entities` & `memory_entities`: Lightweight 1-hop code/file/topic knowledge graph
 * - `memory_edges`: Directed memory-to-memory relationships (SUPERSEDES, CONFLICTS_WITH, etc.)
 * - `memory_audit_log`: Immutable audit trail of plan changes and conflict resolutions
 * - `rex_meta`: Records which embedding model and dimension built the vector index (schema v3)
 */

export const CURRENT_SQLITE_SCHEMA_VERSION = 4;
/** Version of the embedding identity layout stored in `rex_meta` (`embedding_schema_version`). */
export const EMBEDDING_SCHEMA_VERSION = 1;
/**
 * Embedding configuration assumed for every v0.1.x database, which has no `rex_meta`.
 * Matches the defaults in `src/config/env.ts`.
 */
export const LEGACY_EMBEDDING_MODEL = "Xenova/all-MiniLM-L6-v2";
export const LEGACY_EMBEDDING_DIMS = 384;
/** Key/value metadata. Created by the 2 -> 3 migration, so it is not part of `CORE_SQLITE_DDL`. */
export const REX_META_DDL = `
CREATE TABLE IF NOT EXISTS rex_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;
/** Reads N from a `memories_vec` definition containing `embedding float[N]`. */
export function parseVecTableDimensions(sql: string | null | undefined): number | null {
  const match = /embedding\s+float\[(\d+)\]/i.exec(sql ?? "");
  return match ? Number(match[1]) : null;
}

export const MEMORIES_FTS_DDL = `
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  memory_id UNINDEXED,
  topic_key,
  symbols_text,
  file_paths_text,
  tags_text,
  content,
  tokenize = 'unicode61'
);
`;

export const CORE_SQLITE_DDL = `
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL,
  session_id TEXT,
  tier TEXT NOT NULL CHECK (tier IN ('working', 'episodic', 'semantic', 'procedural')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'archived', 'invalidated')),
  topic_key TEXT,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  token_count INTEGER NOT NULL,
  source_authority TEXT NOT NULL DEFAULT 'agent_inferred' CHECK (source_authority IN ('user_explicit', 'verified_code', 'agent_inferred')),
  validity_score REAL NOT NULL DEFAULT 1.0,
  conflict_flagged INTEGER NOT NULL DEFAULT 0,
  superseded_by TEXT,
  file_paths_json TEXT NOT NULL DEFAULT '[]',
  symbols_json TEXT NOT NULL DEFAULT '[]',
  tags_json TEXT NOT NULL DEFAULT '[]',
  embedding_status TEXT NOT NULL DEFAULT 'pending' CHECK (embedding_status IN ('ready', 'pending', 'skipped')),
  embedding_blob BLOB,
  access_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_memories_repo_status_tier
  ON memories(repo_id, status, tier);

CREATE INDEX IF NOT EXISTS idx_memories_content_hash
  ON memories(repo_id, content_hash);

CREATE INDEX IF NOT EXISTS idx_memories_topic_key
  ON memories(repo_id, topic_key)
  WHERE status = 'active' AND topic_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_memories_expires_at
  ON memories(expires_at)
  WHERE status = 'active' AND expires_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_memories_pending_emb
  ON memories(embedding_status)
  WHERE status = 'active' AND embedding_status = 'pending';

CREATE INDEX IF NOT EXISTS idx_memories_conflicts
  ON memories(conflict_flagged)
  WHERE status = 'active' AND conflict_flagged = 1;

CREATE TABLE IF NOT EXISTS entities (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('file', 'symbol', 'error_code', 'topic')),
  normalized_name TEXT NOT NULL,
  UNIQUE(repo_id, entity_type, normalized_name)
);

CREATE TABLE IF NOT EXISTS memory_entities (
  memory_id TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  relation_type TEXT NOT NULL,
  provenance TEXT NOT NULL DEFAULT 'unknown' CHECK (provenance IN ('explicit', 'extracted', 'heuristic', 'unknown')),
  PRIMARY KEY (memory_id, entity_id, relation_type),
  FOREIGN KEY (memory_id) REFERENCES memories(id) ON DELETE CASCADE,
  FOREIGN KEY (entity_id) REFERENCES entities(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_memory_entities_entity
  ON memory_entities(entity_id);

CREATE TABLE IF NOT EXISTS memory_edges (
  source_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  edge_type TEXT NOT NULL CHECK (edge_type IN ('MODIFIES_FILE', 'MENTIONS_SYMBOL', 'SUPERSEDES', 'CONFLICTS_WITH', 'CONSOLIDATED_FROM')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (source_id, target_id, edge_type)
);

CREATE INDEX IF NOT EXISTS idx_memory_edges_target
  ON memory_edges(target_id);

CREATE TABLE IF NOT EXISTS memory_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id TEXT NOT NULL,
  action TEXT NOT NULL,
  old_status TEXT,
  new_status TEXT,
  related_id TEXT,
  reason TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_memory_id
  ON memory_audit_log(memory_id);
`;

export function buildVecTableDdl(dimensions: number): string {
  const safeDims = Math.max(16, Math.floor(dimensions));
  return `
CREATE VIRTUAL TABLE IF NOT EXISTS memories_vec USING vec0(
  memory_id TEXT PRIMARY KEY,
  embedding float[${safeDims}]
);
`;
}
