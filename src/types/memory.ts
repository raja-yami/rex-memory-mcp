export type MemoryTier = "working" | "episodic" | "semantic" | "procedural";

export type MemoryStatus = "active" | "superseded" | "archived" | "invalidated";

export type SourceAuthority = "user_explicit" | "verified_code" | "agent_inferred";

export const AUTHORITY_RANK: Record<SourceAuthority, number> = {
  user_explicit: 3,
  verified_code: 2,
  agent_inferred: 1,
};

export type EmbeddingStatus = "ready" | "pending" | "skipped";

export type EntityType = "file" | "symbol" | "error_code" | "topic";

export type LinkProvenance = "explicit" | "extracted" | "heuristic" | "unknown";

export interface ExtractedLinkProvenance {
  files: Record<string, Exclude<LinkProvenance, "unknown">>;
  symbols: Record<string, Exclude<LinkProvenance, "unknown">>;
  errorCodes: Record<string, Exclude<LinkProvenance, "unknown">>;
}

export type ReportFormat = "markdown" | "json";

export interface HotModuleEntry {
  filePath: string;
  activeMemoryCount: number;
  tiers: MemoryTier[];
}

export interface UnresolvedConflictDiagnostic {
  id: string;
  tier: MemoryTier;
  topicKey: string | null;
  sourceAuthority: SourceAuthority;
  updatedAt: string;
  relatedIds: string[];
  preview: string;
}

export interface UnreadMemoryDiagnostic {
  id: string;
  tier: MemoryTier;
  topicKey: string | null;
  updatedAt: string;
  tokenCount: number;
  preview: string;
}

export interface SupersedeChainDiagnostic {
  activeId: string;
  topicKey: string | null;
  tier: MemoryTier;
  supersededIds: string[];
  updatedAt: string;
}

export interface DiagnosticStorageSummary {
  latestUpdatedAt: string | null;
  entityCountsByType: Record<EntityType, number>;
  provenanceCounts: Record<LinkProvenance, number>;
  hotModules: HotModuleEntry[];
  unresolvedConflicts: UnresolvedConflictDiagnostic[];
  unreadActiveMemories: UnreadMemoryDiagnostic[];
  supersedeChains: SupersedeChainDiagnostic[];
}

export interface DiagnosticReport {
  /** Privacy notice: previews contain unredacted memory text. */
  warning: string;
  repoId: string;
  displayName: string;
  canonicalRoot: string;
  dbPath: string;
  dbSizeBytes: number;
  schemaVersion: number;
  migrationPending: boolean;
  sqliteVecEnabled: boolean;
  dataVersion: number;
  latestUpdatedAt: string | null;
  countsByTier: Record<MemoryTier, number>;
  supersededCount: number;
  archivedCount: number;
  pendingEmbeddingsCount: number;
  unresolvedConflictsCount: number;
  embeddingIndex: {
    configuredMode: "onnx" | "bm25-only";
    configuredModel: string;
    configuredDimensions: number;
    indexStatus: "ok" | "mismatch_dims" | "mismatch_model";
    indexModel: string;
    indexDimensions: number;
  };
  /** `performed` only when `--check-integrity` is passed; otherwise `integrity` is absent. */
  integrityCheck: "performed" | "skipped";
  integrity?: IntegrityReport;
  linkHealth?: LinkHealthReport;
  entityCountsByType: Record<EntityType, number>;
  provenanceCounts: Record<LinkProvenance, number>;
  hotModules: HotModuleEntry[];
  unresolvedConflicts: UnresolvedConflictDiagnostic[];
  unreadActiveMemories: UnreadMemoryDiagnostic[];
  supersedeChains: SupersedeChainDiagnostic[];
  notice?: string;
}

export type MemoryEdgeType =
  | "MODIFIES_FILE"
  | "MENTIONS_SYMBOL"
  | "SUPERSEDES"
  | "CONFLICTS_WITH"
  | "CONSOLIDATED_FROM";

export interface ResolvedRepoIdentity {
  repoId: string;
  canonicalRoot: string;
  displayName: string;
  gitRemote?: string;
  resolutionSource: "explicit_arg" | "mcp_root" | "process_cwd";
}

export interface MemoryInputEntry {
  content: string;
  tier: MemoryTier;
  topicKey?: string;
  filePaths?: string[];
  symbols?: string[];
  tags?: string[];
  sourceAuthority?: SourceAuthority;
  supersedesIds?: string[];
  ttlHours?: number;
}

export interface IngestedMemoryEvent {
  repoId: string;
  sessionId?: string;
  timestamp: string;
  rawContent: string;
  normalizedContent: string;
  contentHash: string;
  estimatedTokens: number;
  tier: MemoryTier;
  topicKey?: string;
  filePaths: string[];
  symbols: string[];
  errorCodes: string[];
  linkProvenance?: ExtractedLinkProvenance;
  tags: string[];
  sourceAuthority: SourceAuthority;
  supersedesIds: string[];
  ttlHours?: number;
}

export interface ClassifiedMemoryCandidate extends IngestedMemoryEvent {
  validityScore: number;
  expiresAt: string | null;
  requiresEmbedding: boolean;
}

export interface MemoryRecord {
  id: string;
  repoId: string;
  sessionId: string | null;
  tier: MemoryTier;
  status: MemoryStatus;
  topicKey: string | null;
  content: string;
  contentHash: string;
  tokenCount: number;
  sourceAuthority: SourceAuthority;
  validityScore: number;
  conflictFlagged: boolean;
  supersededBy: string | null;
  filePaths: string[];
  symbols: string[];
  tags: string[];
  embeddingStatus: EmbeddingStatus;
  accessCount: number;
  createdAt: string;
  updatedAt: string;
  expiresAt: string | null;
}

export interface DetectedConflict {
  newMemoryId?: string;
  existingMemoryId: string;
  existingContent: string;
  existingTopicKey: string | null;
  existingAuthority: SourceAuthority;
  similarity: number;
  sharedFiles: string[];
  reason: "same_topic_key" | "high_vector_and_entity_overlap" | "authority_mismatch";
  autoSuperseded: boolean;
}

export interface ConflictAnalysisResult {
  exactDuplicateOfId: string | null;
  idsToAutoSupersede: string[];
  ambiguousConflicts: DetectedConflict[];
}

export interface StoredEntryReceipt {
  id: string;
  tier: MemoryTier;
  action: "inserted" | "deduplicated" | "superseded_existing";
  supersededIds: string[];
  embeddingStatus: EmbeddingStatus;
}

export interface StoreBatchResult {
  repoId: string;
  stored: StoredEntryReceipt[];
  conflicts: Array<{
    newId: string;
    existingId: string;
    similarity: number;
    reason: string;
  }>;
  embeddingModeUsed: "onnx-ready" | "bm25-deferred";
}

export interface RetrievalQuery {
  repoId: string;
  query: string;
  activeFiles?: string[];
  tiers?: MemoryTier[];
  maxTokens: number;
  includeHistory?: boolean;
  sessionId?: string;
  enableGraph2Hop?: boolean;
}

export interface RetrievedMemoryItem {
  id: string;
  tier: MemoryTier;
  status: MemoryStatus;
  score: number;
  topicKey: string | null;
  content: string;
  filePaths: string[];
  symbols: string[];
  sourceAuthority: SourceAuthority;
  updatedAt: string;
  tokenCount: number;
  conflictWarning?: string;
}

export interface RetrievalResult {
  repoId: string;
  tokensUsed: number;
  maxTokens: number;
  omittedCount: number;
  /** Only present when `omittedCount > 0` and the field fits within `maxTokens`. */
  tokensIfAll?: number;
  retrievalMode: "hybrid-onnx-bm25" | "lexical-bm25-graph";
  /** Only present when the vector index does not match the configuration. */
  notice?: string;
  cacheHit: boolean;
  items: RetrievedMemoryItem[];
}

export type ConflictResolutionStrategy = "keep_winner" | "merge" | "invalidate_all";

export interface ResolveConflictInput {
  repoId: string;
  winningId?: string;
  losingIds: string[];
  resolution: ConflictResolutionStrategy;
  mergedContent?: string;
  mergedTier?: MemoryTier;
  mergedTopicKey?: string;
  reason?: string;
}

export interface ResolveConflictResult {
  repoId: string;
  resolvedCount: number;
  activeId: string | null;
  archivedIds: string[];
  auditTimestamp: string;
}

export type PruneStrategy = "standard" | "aggressive" | "prepare_consolidation";

export interface ConsolidationCandidateCluster {
  clusterKey: string;
  episodicIds: string[];
  filePaths: string[];
  combinedPreview: string;
  estimatedSavedTokens: number;
}

export interface PruneResult {
  repoId: string;
  dryRun: boolean;
  strategy: PruneStrategy;
  expiredArchived: number;
  duplicatesMerged: number;
  decayedArchived: number;
  pendingEmbeddingsBackfilled: number;
  consolidationCandidates: ConsolidationCandidateCluster[];
  /** Only present for a dry run on a repository that has no database yet. Nothing was created. */
  status?: "not_initialized";
}

/** Outcome of `--reindex`: the vector index was rebuilt with the configured model. */
export interface ReindexResult {
  repoId: string;
  /** Memories whose vector was written to the new index. */
  reindexed: number;
  /** Memories changed during the run. They stay pending and are embedded by normal backfill. */
  skipped: number;
  previousStatus: "ok" | "mismatch_dims" | "mismatch_model";
  indexDimensions: number;
  indexModel: string;
}
export interface LinkHealthReport {
  checked: number;
  missing: string[];
  truncated: boolean;
  uncheckedCount: number;
}

export interface IntegrityReport {
  ok: boolean;
  sqliteIntegrity: {
    ok: boolean;
    messages: string[];
  };
  foreignKeys: {
    ok: boolean;
    violations: number;
  };
  ftsIndex: {
    ok: boolean;
    tablePresent: boolean;
    missingRows: number;
    orphanRows: number;
    contentMismatches: number;
    error?: string;
  };
  orphans: {
    memoryEntities: number;
    memoryEdges: number;
    supersededBy: number;
  };
}

export type ExportFormat = "jsonl" | "markdown";

export interface ExportedEntityRecord {
  id: string;
  repoId: string;
  entityType: EntityType;
  normalizedName: string;
}

export interface ExportedMemoryEntityRecord {
  memoryId: string;
  entityId: string;
  entityType: EntityType;
  normalizedName: string;
  relationType: string;
  provenance?: LinkProvenance;
}

export interface ExportedMemoryEdgeRecord {
  sourceId: string;
  targetId: string;
  edgeType: MemoryEdgeType;
  createdAt: string;
}

export interface ExportedAuditRecord {
  id: number;
  memoryId: string;
  action: string;
  oldStatus: string | null;
  newStatus: string | null;
  relatedId: string | null;
  reason: string | null;
  createdAt: string;
}

export interface RepositoryExportSnapshot {
  repoId: string;
  canonicalRoot: string;
  displayName: string;
  schemaVersion: number;
  meta: Record<string, string>;
  counts: {
    memories: number;
    entities: number;
    memoryEntities: number;
    edges: number;
    audits: number;
  };
  memories: MemoryRecord[];
  entities: ExportedEntityRecord[];
  memoryEntities: ExportedMemoryEntityRecord[];
  edges: ExportedMemoryEdgeRecord[];
  audits: ExportedAuditRecord[];
}

export type ImportMode = "merge" | "replace";

export interface ImportLineError {
  line: number;
  message: string;
}

export interface ParsedImportBundle {
  sourceRepoId: string | null;
  memories: MemoryRecord[];
  memoryEntities: ExportedMemoryEntityRecord[];
  edges: ExportedMemoryEdgeRecord[];
  audits: ExportedAuditRecord[];
  errors: ImportLineError[];
}

export interface ImportMemoriesResult {
  ok: boolean;
  repoId: string;
  sourceRepoId: string | null;
  remappedRepoId: boolean;
  mode: ImportMode;
  imported: number;
  skipped: number;
  errors: ImportLineError[];
}

export interface DiscoveredRepoDatabase {
  repoId: string;
  slug: string;
  dbPath: string;
  dbSizeBytes: number;
  schemaVersion: number;
  activeMemories: number;
  totalMemories: number;
  latestUpdatedAt: string | null;
}

export interface RepoIdMappingProposal {
  fromRepoId: string;
  toRepoId: string;
  slugMatch: boolean;
  matchingFilesCount: number;
  checkedFilesCount: number;
  activeMemories: number;
  totalMemories: number;
  score: number;
}

export interface RepoIdMappingPlan {
  target: {
    repoId: string;
    slug: string;
    canonicalRoot: string;
    hasDatabase: boolean;
  };
  databases: DiscoveredRepoDatabase[];
  proposals: RepoIdMappingProposal[];
}

export interface ApplyRepoIdMappingResult {
  ok: boolean;
  fromRepoId: string;
  toRepoId: string;
  mode: ImportMode;
  imported: number;
  skipped: number;
  sourceDeleted: boolean;
}

export interface RepoStatusReport {
  repoId: string;
  canonicalRoot: string;
  dbPath: string;
  dbSizeBytes: number;
  sqliteVecEnabled: boolean;
  dataVersion: number;
  countsByTier: Record<MemoryTier, number>;
  supersededCount: number;
  archivedCount: number;
  pendingEmbeddingsCount: number;
  unresolvedConflictsCount: number;
  hotCache: {
    entries: number;
    hits: number;
    misses: number;
    hitRate: number;
  };
  embeddingEngine: {
    configuredMode: "onnx" | "bm25-only";
    modelId: string;
    dimensions: number;
    runtimeState: "unloaded" | "loading" | "ready" | "disabled" | "error";
    loadedInRam: boolean;
    /** `ok`, or a mismatch between the configured model and the stored vector index. */
    indexStatus: "ok" | "mismatch_dims" | "mismatch_model";
    /** Dimension of the vector table actually in the database. `dimensions` is the configured value. */
    indexDimensions: number;
    /** Model recorded in the database when the vector index was built. `modelId` is the configured value. */
    indexModel: string;
  };
  /** Only present when `check_links: true` is passed to `memory_status`. Advisory read-only scan. */
  linkHealth?: LinkHealthReport;
  /** Only present when `check_integrity: true` is passed to `memory_status`. Read-only DB/FTS/orphan validation. */
  integrity?: IntegrityReport;
  /** Only present when the vector index does not match the configuration. */
  notice?: string;
  /**
   * Only present (with `migrationPending: true`) when the database file is still at an older schema.
   * `memory_status` never migrates; the first store, retrieve or real prune does.
   */
  schemaVersion?: number;
  migrationPending?: true;
}

/** `memory_status` for a repository that has no database yet. Nothing is created. */
export interface NotInitializedStatusReport {
  /** Optional explanation of an offline model load failure. */
  notice?: string;
  status: "not_initialized";
  repoId: string;
  canonicalRoot: string;
  dbPath: string;
  embeddingEngine: {
    configuredMode: "onnx" | "bm25-only";
    modelId: string;
    dimensions: number;
    runtimeState: "unloaded" | "loading" | "ready" | "disabled" | "error";
    loadedInRam: boolean;
  };
}
