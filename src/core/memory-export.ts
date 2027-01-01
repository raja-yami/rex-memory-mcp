import type {
  ExportFormat,
  MemoryRecord,
  MemoryTier,
  RepositoryExportSnapshot,
} from "../types/memory.js";

export const EXPORT_JSONL_FORMAT = "rex-memory-jsonl";
export const EXPORT_MARKDOWN_FORMAT = "rex-memory-markdown";
export const EXPORT_SCHEMA_VERSION = 1;

function yamlScalar(value: string): string {
  return JSON.stringify(value);
}

/**
 * Serializes a repository memory snapshot into self-contained, deterministic JSON Lines (`\n`).
 * Readable directly by jq, Python, Node, or standard text tools without requiring Rex.
 */
export function formatExportJsonl(
  snapshot: RepositoryExportSnapshot,
  exportedAt: string = new Date().toISOString()
): string {
  const lines: string[] = [];

  lines.push(
    JSON.stringify({
      type: "header",
      format: EXPORT_JSONL_FORMAT,
      exportVersion: EXPORT_SCHEMA_VERSION,
      warning: "Unredacted memory export; do not commit if it contains sensitive data.",
      exportedAt,
      repoId: snapshot.repoId,
      canonicalRoot: snapshot.canonicalRoot,
      displayName: snapshot.displayName,
      schemaVersion: snapshot.schemaVersion,
      meta: snapshot.meta,
      counts: snapshot.counts,
    })
  );

  for (const mem of snapshot.memories) {
    lines.push(
      JSON.stringify({
        type: "memory",
        id: mem.id,
        repoId: mem.repoId,
        sessionId: mem.sessionId,
        tier: mem.tier,
        status: mem.status,
        topicKey: mem.topicKey,
        content: mem.content,
        contentHash: mem.contentHash,
        tokenCount: mem.tokenCount,
        sourceAuthority: mem.sourceAuthority,
        validityScore: mem.validityScore,
        conflictFlagged: mem.conflictFlagged,
        supersededBy: mem.supersededBy,
        filePaths: mem.filePaths,
        symbols: mem.symbols,
        tags: mem.tags,
        embeddingStatus: mem.embeddingStatus,
        accessCount: mem.accessCount,
        createdAt: mem.createdAt,
        updatedAt: mem.updatedAt,
        expiresAt: mem.expiresAt,
      })
    );
  }

  for (const ent of snapshot.entities) {
    lines.push(
      JSON.stringify({
        type: "entity",
        id: ent.id,
        repoId: ent.repoId,
        entityType: ent.entityType,
        normalizedName: ent.normalizedName,
      })
    );
  }

  for (const link of snapshot.memoryEntities) {
    lines.push(
      JSON.stringify({
        type: "memory_entity",
        memoryId: link.memoryId,
        entityId: link.entityId,
        entityType: link.entityType,
        normalizedName: link.normalizedName,
        relationType: link.relationType,
        provenance: link.provenance ?? "unknown",
      })
    );
  }

  for (const edge of snapshot.edges) {
    lines.push(
      JSON.stringify({
        type: "edge",
        sourceId: edge.sourceId,
        targetId: edge.targetId,
        edgeType: edge.edgeType,
        createdAt: edge.createdAt,
      })
    );
  }

  for (const audit of snapshot.audits) {
    lines.push(
      JSON.stringify({
        type: "audit",
        id: audit.id,
        memoryId: audit.memoryId,
        action: audit.action,
        oldStatus: audit.oldStatus,
        newStatus: audit.newStatus,
        relatedId: audit.relatedId,
        reason: audit.reason,
        createdAt: audit.createdAt,
      })
    );
  }

  return lines.join("\n") + "\n";
}

function renderMemoryBullet(mem: MemoryRecord): string {
  const parts: string[] = [`- **[${mem.id}]**`];
  if (mem.topicKey) parts.push(`\`${mem.topicKey}\``);
  parts.push(`*(${mem.sourceAuthority}, updated ${mem.updatedAt.slice(0, 10)})*`);
  if (mem.conflictFlagged) parts.push(`**[CONFLICT FLAGGED]**`);

  const metaLines: string[] = [];
  if (mem.filePaths.length > 0) {
    metaLines.push(`  - Files: ${mem.filePaths.map((f) => `\`${f}\``).join(", ")}`);
  }
  if (mem.symbols.length > 0) {
    metaLines.push(`  - Symbols: ${mem.symbols.map((s) => `\`${s}\``).join(", ")}`);
  }
  if (mem.tags.length > 0) {
    metaLines.push(`  - Tags: ${mem.tags.map((t) => `\`${t}\``).join(", ")}`);
  }

  const indentedContent = mem.content
    .split(/\r?\n/)
    .map((line) => `  ${line}`)
    .join("\n");

  return [parts.join(" "), indentedContent, ...metaLines].join("\n");
}

/**
 * Serializes a repository memory snapshot into a single compact Markdown document
 * with YAML front matter and an explicit privacy warning (ADR 0004 Decision #5, X-2).
 */
export function formatExportMarkdown(
  snapshot: RepositoryExportSnapshot,
  exportedAt: string = new Date().toISOString()
): string {
  const nowIso = exportedAt;
  const activeMemories = snapshot.memories.filter(
    (m) => m.status === "active" && (!m.expiresAt || m.expiresAt > nowIso)
  );
  const historicalMemories = snapshot.memories.filter(
    (m) => m.status !== "active" || Boolean(m.expiresAt && m.expiresAt <= nowIso)
  );

  const frontMatter = [
    "---",
    `format: ${EXPORT_MARKDOWN_FORMAT}`,
    `export_version: ${EXPORT_SCHEMA_VERSION}`,
    `exported_at: ${yamlScalar(exportedAt)}`,
    `repo_id: ${yamlScalar(snapshot.repoId)}`,
    `display_name: ${yamlScalar(snapshot.displayName)}`,
    `schema_version: ${snapshot.schemaVersion}`,
    `active_memories: ${activeMemories.length}`,
    `historical_memories: ${historicalMemories.length}`,
    `privacy_notice: "Contains unredacted local project memory text. Review carefully for secrets, credentials, personal data, internal paths, or proprietary decisions before sharing or committing."`,
    "---",
  ].join("\n");

  const sections: string[] = [
    frontMatter,
    "",
    `# Project Memory Export: ${snapshot.displayName} (\`${snapshot.repoId}\`)`,
    "",
    "> [!WARNING]",
    "> **Privacy Warning:** Rex Memory stores project notes unredacted on local disk. Before committing this file to version control or sharing it externally, inspect every entry below for secrets, API keys, credentials, personal data, internal URLs/paths, or confidential architectural details.",
    "",
  ];

  const tierOrder: Array<{ tier: MemoryTier; title: string }> = [
    { tier: "procedural", title: "Procedural Rules & Conventions" },
    { tier: "semantic", title: "Semantic Architecture & Decisions" },
    { tier: "working", title: "Active Working Focus" },
    { tier: "episodic", title: "Episodic Bug Fixes & Investigation Notes" },
  ];

  for (const { tier, title } of tierOrder) {
    const items = activeMemories.filter((m) => m.tier === tier);
    if (items.length === 0) continue;
    sections.push(`## ${title} (${items.length})`, "");
    for (const mem of items) {
      sections.push(renderMemoryBullet(mem), "");
    }
  }

  if (activeMemories.length === 0) {
    sections.push("## Active Memories (0)", "", "_No active memories stored._", "");
  }

  if (historicalMemories.length > 0) {
    sections.push(`## Superseded & Historical Memories (${historicalMemories.length})`, "");
    for (const mem of historicalMemories) {
      const supNote = mem.supersededBy ? ` -> superseded by \`${mem.supersededBy}\`` : "";
      const topic = mem.topicKey ? ` \`${mem.topicKey}\`` : "";
      const preview = mem.content.replace(/\s+/g, " ").trim();
      sections.push(
        `- **[${mem.id}]** *(${mem.status}, ${mem.tier}${supNote})*${topic}: ${preview}`
      );
    }
    sections.push("");
  }

  return sections.join("\n").trimEnd() + "\n";
}

export function formatRepositoryExport(
  snapshot: RepositoryExportSnapshot,
  format: ExportFormat,
  exportedAt?: string
): string {
  return format === "markdown"
    ? formatExportMarkdown(snapshot, exportedAt)
    : formatExportJsonl(snapshot, exportedAt);
}
