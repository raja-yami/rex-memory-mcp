import { checkSecret } from "./secret-guard.js";
import { extractCodeEntities } from "./code-extractor.js";
import { memoryContentHash } from "./content-hash.js";
import { normalizeRelativeFilePath } from "./repo-resolver.js";
import { estimateTokens } from "./token-budget.js";
import { EXPORT_JSONL_FORMAT, EXPORT_SCHEMA_VERSION } from "./memory-export.js";
import type {
  EmbeddingStatus,
  EntityType,
  ExportedAuditRecord,
  ExportedMemoryEdgeRecord,
  ExportedMemoryEntityRecord,
  ImportLineError,
  LinkProvenance,
  MemoryEdgeType,
  MemoryRecord,
  MemoryStatus,
  MemoryTier,
  ParsedImportBundle,
  SourceAuthority,
} from "../types/memory.js";

const VALID_TIERS = new Set<MemoryTier>(["working", "episodic", "semantic", "procedural"]);
const VALID_STATUSES = new Set<MemoryStatus>(["active", "superseded", "archived", "invalidated"]);
const VALID_AUTHORITIES = new Set<SourceAuthority>([
  "user_explicit",
  "verified_code",
  "agent_inferred",
]);
const VALID_EMBEDDING_STATUSES = new Set<EmbeddingStatus>(["ready", "pending", "skipped"]);
const VALID_ENTITY_TYPES = new Set<EntityType>(["file", "symbol", "error_code", "topic"]);
const VALID_LINK_PROVENANCES = new Set<LinkProvenance>([
  "explicit",
  "extracted",
  "heuristic",
  "unknown",
]);
const VALID_EDGE_TYPES = new Set<MemoryEdgeType>([
  "MODIFIES_FILE",
  "MENTIONS_SYMBOL",
  "SUPERSEDES",
  "CONFLICTS_WITH",
  "CONSOLIDATED_FROM",
]);

function hasNullByte(value: string): boolean {
  return value.includes("\u0000");
}

function isNonEmptySafeString(value: unknown, maxLen: number): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= maxLen &&
    !hasNullByte(value)
  );
}

// Unknown field names may themselves carry sensitive data.
const importFields = new Set([
  "content", "topicKey", "topic", "tags", "reasoning", "filePaths", "symbols", "sessionId", "normalizedName",
]);

function parseSafeStringArray(
  value: unknown,
  fieldName: string,
  maxItems: number,
  maxItemLen: number,
  disallowParentTraversal = false
): { ok: true; items: string[] } | { ok: false; message: string } {
  if (value === undefined) return { ok: true, items: [] };
  if (!Array.isArray(value)) {
    return { ok: false, message: `Field '${fieldName}' must be an array of strings.` };
  }
  if (value.length > maxItems) {
    return { ok: false, message: `Field '${fieldName}' exceeds maximum length (${maxItems}).` };
  }
  const items: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || hasNullByte(item) || item.trim().length === 0 || item.length > maxItemLen) {
      return { ok: false, message: `Field '${fieldName}' contains an invalid string entry.` };
    }
    if (disallowParentTraversal && item.split(/[\\/]/).includes("..")) {
      return { ok: false, message: `Field '${fieldName}' must not contain '..' traversal segments.` };
    }
    items.push(item.trim());
  }
  return { ok: true, items };
}

/**
 * Parses and validates a JSONL export payload line-by-line before any database write.
 * Collects all line errors with 1-based line numbers so broken inputs never partially mutate storage.
 */
export function parseAndValidateImportJsonl(rawJsonl: string, blockSecrets = false): ParsedImportBundle {
  const errors: ImportLineError[] = [];
  const memories: MemoryRecord[] = [];
  const memoryEntities: ExportedMemoryEntityRecord[] = [];
  const edges: ExportedMemoryEdgeRecord[] = [];
  const audits: ExportedAuditRecord[] = [];
  const seenMemoryIds = new Set<string>();

  let sourceRepoId: string | null = null;
  let sawHeader = false;
  let nonEmptyLines = 0;

  const rawLines = rawJsonl.split(/\r?\n/);
  for (let idx = 0; idx < rawLines.length; idx++) {
    const lineNo = idx + 1;
    const trimmed = rawLines[idx]!.trim();
    if (!trimmed) continue;
    nonEmptyLines++;

    let obj: Record<string, unknown>;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        errors.push({ line: lineNo, message: "JSONL line must be a JSON object." });
        continue;
      }
      obj = parsed as Record<string, unknown>;
    } catch (err) {
      errors.push({
        line: lineNo,
        message: blockSecrets ? "Malformed JSON." : `Malformed JSON: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    if (blockSecrets) {
      for (const [field, value] of Object.entries(obj)) {
        const label = importFields.has(field) ? field : "import record";
        checkSecret(`line ${lineNo}: ${label}`, value);
      }
    }
    const type = obj.type;
    if (typeof type !== "string") {
      errors.push({ line: lineNo, message: "Missing string 'type' field." });
      continue;
    }

    if (type === "header") {
      if (sawHeader) {
        errors.push({ line: lineNo, message: "Duplicate 'header' line in JSONL import." });
        continue;
      }
      sawHeader = true;
      if (obj.format !== EXPORT_JSONL_FORMAT) {
        errors.push({
          line: lineNo,
          message: `Unsupported export format '${String(obj.format)}' (expected '${EXPORT_JSONL_FORMAT}').`,
        });
      }
      if (obj.exportVersion !== EXPORT_SCHEMA_VERSION) {
        errors.push({
          line: lineNo,
          message: `Unsupported exportVersion '${String(obj.exportVersion)}' (expected ${EXPORT_SCHEMA_VERSION}).`,
        });
      }
      if (obj.repoId !== undefined) {
        if (!isNonEmptySafeString(obj.repoId, 200)) {
          errors.push({ line: lineNo, message: "Invalid 'repoId' in header." });
        } else {
          sourceRepoId = obj.repoId.trim();
        }
      }
      continue;
    }

    if (type === "memory") {
      if (!isNonEmptySafeString(obj.id, 96) || !/^[a-zA-Z0-9_:-]+$/.test(obj.id.trim())) {
        errors.push({ line: lineNo, message: "Invalid or missing memory 'id'." });
        continue;
      }
      const id = obj.id.trim();
      if (seenMemoryIds.has(id)) {
        errors.push({ line: lineNo, message: `Duplicate memory id '${id}' in import file.` });
        continue;
      }

      if (typeof obj.tier !== "string" || !VALID_TIERS.has(obj.tier as MemoryTier)) {
        errors.push({
          line: lineNo,
          message: `Invalid memory 'tier' '${String(obj.tier)}' (expected working, episodic, semantic, or procedural).`,
        });
        continue;
      }
      const tier = obj.tier as MemoryTier;

      const statusRaw = obj.status === undefined ? "active" : obj.status;
      if (typeof statusRaw !== "string" || !VALID_STATUSES.has(statusRaw as MemoryStatus)) {
        errors.push({
          line: lineNo,
          message: `Invalid memory 'status' '${String(statusRaw)}'.`,
        });
        continue;
      }
      const status = statusRaw as MemoryStatus;

      if (
        typeof obj.content !== "string" ||
        hasNullByte(obj.content) ||
        obj.content.trim().length < 3 ||
        obj.content.length > 4000
      ) {
        errors.push({
          line: lineNo,
          message: "Memory 'content' must be a non-empty string between 3 and 4000 characters without null bytes.",
        });
        continue;
      }
      const normalizedContent = obj.content.replace(/\r\n/g, "\n").trim();

      const authRaw = obj.sourceAuthority === undefined ? "agent_inferred" : obj.sourceAuthority;
      if (typeof authRaw !== "string" || !VALID_AUTHORITIES.has(authRaw as SourceAuthority)) {
        errors.push({
          line: lineNo,
          message: `Invalid memory 'sourceAuthority' '${String(authRaw)}'.`,
        });
        continue;
      }
      const sourceAuthority = authRaw as SourceAuthority;

      if (
        obj.topicKey !== undefined &&
        obj.topicKey !== null &&
        (!isNonEmptySafeString(obj.topicKey, 120))
      ) {
        errors.push({ line: lineNo, message: "Invalid memory 'topicKey'." });
        continue;
      }
      const topicKey =
        typeof obj.topicKey === "string" ? obj.topicKey.trim() : null;

      if (
        obj.sessionId !== undefined &&
        obj.sessionId !== null &&
        !isNonEmptySafeString(obj.sessionId, 120)
      ) {
        errors.push({ line: lineNo, message: "Invalid memory 'sessionId'." });
        continue;
      }
      const sessionId = typeof obj.sessionId === "string" ? obj.sessionId.trim() : null;

      const filesRes = parseSafeStringArray(obj.filePaths, "filePaths", 50, 260, true);
      if (!filesRes.ok) {
        errors.push({ line: lineNo, message: filesRes.message });
        continue;
      }
      const normalizedFilePaths = filesRes.items
        .map((fp) => normalizeRelativeFilePath(fp))
        .filter(Boolean);

      const symsRes = parseSafeStringArray(obj.symbols, "symbols", 50, 120);
      if (!symsRes.ok) {
        errors.push({ line: lineNo, message: symsRes.message });
        continue;
      }

      const tagsRes = parseSafeStringArray(obj.tags, "tags", 30, 64);
      if (!tagsRes.ok) {
        errors.push({ line: lineNo, message: tagsRes.message });
        continue;
      }

      const validityScore =
        obj.validityScore === undefined ? 1.0 : Number(obj.validityScore);
      if (!Number.isFinite(validityScore) || validityScore < 0 || validityScore > 2) {
        errors.push({ line: lineNo, message: "Invalid memory 'validityScore'." });
        continue;
      }

      const embRaw = obj.embeddingStatus === undefined ? "pending" : obj.embeddingStatus;
      if (typeof embRaw !== "string" || !VALID_EMBEDDING_STATUSES.has(embRaw as EmbeddingStatus)) {
        errors.push({ line: lineNo, message: `Invalid 'embeddingStatus' '${String(embRaw)}'.` });
        continue;
      }

      const createdAt =
        typeof obj.createdAt === "string" && !Number.isNaN(Date.parse(obj.createdAt))
          ? obj.createdAt
          : null;
      const updatedAt =
        typeof obj.updatedAt === "string" && !Number.isNaN(Date.parse(obj.updatedAt))
          ? obj.updatedAt
          : createdAt;
      if (!createdAt || !updatedAt) {
        errors.push({ line: lineNo, message: "Memory requires valid ISO 'createdAt'/'updatedAt' timestamps." });
        continue;
      }

      let expiresAt: string | null = null;
      if (obj.expiresAt !== undefined && obj.expiresAt !== null) {
        if (typeof obj.expiresAt !== "string" || Number.isNaN(Date.parse(obj.expiresAt))) {
          errors.push({ line: lineNo, message: "Invalid memory 'expiresAt' timestamp." });
          continue;
        }
        expiresAt = obj.expiresAt;
      }

      let supersededBy: string | null = null;
      if (obj.supersededBy !== undefined && obj.supersededBy !== null) {
        if (!isNonEmptySafeString(obj.supersededBy, 96)) {
          errors.push({ line: lineNo, message: "Invalid memory 'supersededBy' ID." });
          continue;
        }
        supersededBy = obj.supersededBy.trim();
      }

      const rowRepoId: string =
        typeof obj.repoId === "string" && obj.repoId.trim().length > 0
          ? obj.repoId.trim()
          : sourceRepoId ?? "";
      if (!sourceRepoId && rowRepoId) {
        sourceRepoId = rowRepoId;
      }

      const tokenCountRaw =
        obj.tokenCount === undefined ? estimateTokens(normalizedContent) : Number(obj.tokenCount);
      if (!Number.isInteger(tokenCountRaw) || tokenCountRaw < 0) {
        errors.push({ line: lineNo, message: "Invalid memory 'tokenCount'." });
        continue;
      }

      const accessCountRaw = obj.accessCount === undefined ? 0 : Number(obj.accessCount);
      if (!Number.isInteger(accessCountRaw) || accessCountRaw < 0) {
        errors.push({ line: lineNo, message: "Invalid memory 'accessCount'." });
        continue;
      }

      if (obj.conflictFlagged !== undefined && typeof obj.conflictFlagged !== "boolean") {
        errors.push({ line: lineNo, message: "Field 'conflictFlagged' must be a boolean." });
        continue;
      }

      seenMemoryIds.add(id);
      memories.push({
        id,
        repoId: rowRepoId,
        sessionId,
        tier,
        status,
        topicKey,
        content: normalizedContent,
        contentHash: memoryContentHash(tier, normalizedContent),
        tokenCount: tokenCountRaw,
        sourceAuthority,
        validityScore,
        conflictFlagged: Boolean(obj.conflictFlagged),
        supersededBy,
        filePaths: normalizedFilePaths,
        symbols: symsRes.items,
        tags: tagsRes.items,
        embeddingStatus: embRaw as EmbeddingStatus,
        accessCount: accessCountRaw,
        createdAt,
        updatedAt,
        expiresAt,
      });
      continue;
    }

    if (type === "entity") {
      if (
        !isNonEmptySafeString(obj.id, 64) ||
        typeof obj.entityType !== "string" ||
        !VALID_ENTITY_TYPES.has(obj.entityType as EntityType) ||
        !isNonEmptySafeString(obj.normalizedName, 260)
      ) {
        errors.push({ line: lineNo, message: "Invalid 'entity' record fields." });
      }
      continue;
    }

    if (type === "memory_entity") {
      if (
        !isNonEmptySafeString(obj.memoryId, 96) ||
        typeof obj.entityType !== "string" ||
        !VALID_ENTITY_TYPES.has(obj.entityType as EntityType) ||
        !isNonEmptySafeString(obj.normalizedName, 260) ||
        !isNonEmptySafeString(obj.relationType, 64)
      ) {
        errors.push({ line: lineNo, message: "Invalid 'memory_entity' record fields." });
        continue;
      }
      const provRaw = obj.provenance === undefined ? "unknown" : obj.provenance;
      if (typeof provRaw !== "string" || !VALID_LINK_PROVENANCES.has(provRaw as LinkProvenance)) {
        errors.push({ line: lineNo, message: `Invalid 'memory_entity' provenance '${String(provRaw)}'.` });
        continue;
      }
      memoryEntities.push({
        memoryId: obj.memoryId.trim(),
        entityId: typeof obj.entityId === "string" ? obj.entityId.trim() : "",
        entityType: obj.entityType as EntityType,
        normalizedName: obj.normalizedName.trim().toLowerCase(),
        relationType: obj.relationType.trim(),
        provenance: provRaw as LinkProvenance,
      });
      continue;
    }

    if (type === "edge") {
      if (
        !isNonEmptySafeString(obj.sourceId, 96) ||
        !isNonEmptySafeString(obj.targetId, 96) ||
        typeof obj.edgeType !== "string" ||
        !VALID_EDGE_TYPES.has(obj.edgeType as MemoryEdgeType) ||
        typeof obj.createdAt !== "string" ||
        Number.isNaN(Date.parse(obj.createdAt))
      ) {
        errors.push({ line: lineNo, message: "Invalid 'edge' record fields." });
        continue;
      }
      edges.push({
        sourceId: obj.sourceId.trim(),
        targetId: obj.targetId.trim(),
        edgeType: obj.edgeType as MemoryEdgeType,
        createdAt: obj.createdAt,
      });
      continue;
    }

    if (type === "audit") {
      if (
        !isNonEmptySafeString(obj.memoryId, 96) ||
        !isNonEmptySafeString(obj.action, 64) ||
        typeof obj.createdAt !== "string" ||
        Number.isNaN(Date.parse(obj.createdAt))
      ) {
        errors.push({ line: lineNo, message: "Invalid 'audit' record fields." });
        continue;
      }
      audits.push({
        id: typeof obj.id === "number" && Number.isInteger(obj.id) ? obj.id : audits.length + 1,
        memoryId: obj.memoryId.trim(),
        action: obj.action.trim(),
        oldStatus: typeof obj.oldStatus === "string" ? obj.oldStatus : null,
        newStatus: typeof obj.newStatus === "string" ? obj.newStatus : null,
        relatedId: typeof obj.relatedId === "string" ? obj.relatedId : null,
        reason: typeof obj.reason === "string" ? obj.reason : null,
        createdAt: obj.createdAt,
      });
      continue;
    }

    errors.push({ line: lineNo, message: `Unknown JSONL record type '${type}'.` });
  }

  if (nonEmptyLines === 0) {
    errors.push({ line: 1, message: "Import file is empty." });
  }

  return {
    sourceRepoId,
    memories,
    memoryEntities,
    edges,
    audits,
    errors,
  };
}

/**
 * Derives fallback entity links for memories imported from minimal JSONL files
 * that omitted explicit `memory_entity` lines.
 */
export function deriveFallbackEntityLinks(mem: MemoryRecord): ExportedMemoryEntityRecord[] {
  const extracted = extractCodeEntities(mem.content, mem.filePaths, mem.symbols);
  const links: ExportedMemoryEntityRecord[] = [];
  for (const fp of mem.filePaths) {
    links.push({
      memoryId: mem.id,
      entityId: "",
      entityType: "file",
      normalizedName: fp.toLowerCase(),
      relationType: "MODIFIES_FILE",
      provenance: "unknown",
    });
  }
  for (const sym of mem.symbols) {
    links.push({
      memoryId: mem.id,
      entityId: "",
      entityType: "symbol",
      normalizedName: sym.toLowerCase(),
      relationType: "MENTIONS_SYMBOL",
      provenance: "unknown",
    });
  }
  for (const errCode of extracted.errorCodes) {
    links.push({
      memoryId: mem.id,
      entityId: "",
      entityType: "error_code",
      normalizedName: errCode.toLowerCase(),
      relationType: "MENTIONS_SYMBOL",
      provenance: "unknown",
    });
  }
  if (mem.topicKey) {
    links.push({
      memoryId: mem.id,
      entityId: "",
      entityType: "topic",
      normalizedName: mem.topicKey.toLowerCase(),
      relationType: "MENTIONS_SYMBOL",
      provenance: "unknown",
    });
  }
  return links;
}
