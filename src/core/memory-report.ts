import type { DiagnosticReport, ReportFormat } from "../types/memory.js";

export const REPORT_PRIVACY_WARNING =
  "Unredacted memory previews; review before sharing or committing this report.";

function escapeMermaidLabel(value: string): string {
  return value.replaceAll('"', "'").replace(/[\r\n]+/g, " ").trim();
}

function renderMermaidOverview(report: DiagnosticReport): string[] {
  const lines: string[] = [
    "```mermaid",
    "flowchart LR",
    `  R["${escapeMermaidLabel(report.displayName)} (${report.repoId})"]`,
  ];

  const tierEntries: Array<[string, number]> = [
    ["procedural", report.countsByTier.procedural],
    ["semantic", report.countsByTier.semantic],
    ["working", report.countsByTier.working],
    ["episodic", report.countsByTier.episodic],
  ];
  let tierCount = 0;
  for (const [tier, count] of tierEntries) {
    if (count <= 0) continue;
    const nodeId = `T${tierCount++}`;
    lines.push(`  R --> ${nodeId}["${tier}: ${count}"]`);
  }

  const topModules = report.hotModules.slice(0, 5);
  for (let i = 0; i < topModules.length; i++) {
    const mod = topModules[i]!;
    lines.push(
      `  R --> M${i}["${escapeMermaidLabel(mod.filePath)} (${mod.activeMemoryCount})"]`
    );
  }

  lines.push("```");
  return lines;
}

/**
 * Formats a diagnostic report as deterministic Markdown (no wall-clock timestamps).
 */
export function formatDiagnosticReportMarkdown(
  report: DiagnosticReport,
  options?: { includeMermaid?: boolean }
): string {
  const totalActive =
    report.countsByTier.procedural +
    report.countsByTier.semantic +
    report.countsByTier.working +
    report.countsByTier.episodic;
  const schemaLabel = report.migrationPending
    ? `v${report.schemaVersion} (migration pending)`
    : `v${report.schemaVersion}`;
  const integrity = report.integrity;
  const integrityLine = integrity
    ? `- **Integrity:** **${integrity.ok ? "PASS" : "FAIL"}** (sqlite: ${integrity.sqliteIntegrity.ok ? "ok" : "fail"}, fk_violations: ${integrity.foreignKeys.violations}, fts_ok: ${integrity.ftsIndex.ok}, orphans: entities=${integrity.orphans.memoryEntities}, edges=${integrity.orphans.memoryEdges}, superseded_by=${integrity.orphans.supersededBy})`
    : "- **Integrity:** skipped (opt-in: pass `--check-integrity`)";

  const lines: string[] = [
    `# Rex Memory Diagnostic Report: ${report.displayName} (\`${report.repoId}\`)`,
    "",
    "> [!WARNING]",
    `> **Privacy:** ${report.warning} Rex stores memory text unredacted; previews below may contain secrets, credentials, personal data, or internal paths.`,
    "",
    `- **Canonical Root:** \`${report.canonicalRoot}\``,
    `- **Database Path:** \`${report.dbPath}\` (${report.dbSizeBytes} bytes)`,
    `- **Schema Version:** ${schemaLabel}`,
    `- **Data Version:** ${report.dataVersion}`,
    `- **Latest Memory Update:** ${report.latestUpdatedAt ?? "none"}`,
    `- **Embedding Index:** \`${report.embeddingIndex.indexStatus}\` (model: \`${report.embeddingIndex.indexModel}\`, ${report.embeddingIndex.indexDimensions} dims; configured mode: \`${report.embeddingIndex.configuredMode}\`)`,
    integrityLine,
    "",
  ];

  if (report.notice) {
    lines.push("> [!WARNING]", `> ${report.notice}`, "");
  }

  lines.push(
    "## Memory Counts",
    "",
    "| Category | Count |",
    "| :--- | ---: |",
    `| Active (Total) | ${totalActive} |`,
    `| Active — procedural | ${report.countsByTier.procedural} |`,
    `| Active — semantic | ${report.countsByTier.semantic} |`,
    `| Active — working | ${report.countsByTier.working} |`,
    `| Active — episodic | ${report.countsByTier.episodic} |`,
    `| Superseded | ${report.supersededCount} |`,
    `| Archived / Invalidated | ${report.archivedCount} |`,
    `| Pending Embeddings | ${report.pendingEmbeddingsCount} |`,
    `| Unresolved Conflicts | ${report.unresolvedConflictsCount} |`,
    "",
    "## Entities & Link Provenance",
    "",
    `- **Entities:** file=${report.entityCountsByType.file}, symbol=${report.entityCountsByType.symbol}, error_code=${report.entityCountsByType.error_code}, topic=${report.entityCountsByType.topic}`,
    `- **Link Provenance:** explicit=${report.provenanceCounts.explicit}, extracted=${report.provenanceCounts.extracted}, heuristic=${report.provenanceCounts.heuristic}, unknown=${report.provenanceCounts.unknown}`,
    ""
  );

  if (report.linkHealth) {
    lines.push("## Link Health", "");
    if (report.linkHealth.truncated) {
      lines.push(
        "> [!WARNING]",
        `> **Partial Link Scan (truncated: \`true\`, uncheckedCount: \`${report.linkHealth.uncheckedCount}\`):** Reached the read-only safety cap after checking ${report.linkHealth.checked} unique paths; ${report.linkHealth.uncheckedCount} unique paths were not checked. Do not interpret this partial scan as a full clean link check.`,
        ""
      );
    }
    lines.push(
      `- **Checked:** ${report.linkHealth.checked}`,
      `- **Missing:** ${report.linkHealth.missing.length}`,
      `- **Truncated:** \`${report.linkHealth.truncated}\``,
      `- **Unchecked Count:** ${report.linkHealth.uncheckedCount}`,
      ""
    );
    if (report.linkHealth.missing.length > 0) {
      for (const missingPath of report.linkHealth.missing.slice(0, 50)) {
        lines.push(`- \`${missingPath}\``);
      }
      if (report.linkHealth.missing.length > 50) {
        lines.push(`- _...and ${report.linkHealth.missing.length - 50} more missing paths._`);
      }
      lines.push("");
    }
  }

  lines.push("## Hot Modules", "");
  if (report.hotModules.length === 0) {
    lines.push("_No active file-linked memories._", "");
  } else {
    for (const mod of report.hotModules) {
      lines.push(`- \`${mod.filePath}\` — ${mod.activeMemoryCount} active (${mod.tiers.join(", ")})`);
    }
    lines.push("");
  }

  lines.push("## Unresolved Conflicts", "");
  if (report.unresolvedConflicts.length === 0) {
    lines.push("_No unresolved conflicts._", "");
  } else {
    for (const conflict of report.unresolvedConflicts) {
      const topic = conflict.topicKey ? ` \`${conflict.topicKey}\`` : "";
      const related =
        conflict.relatedIds.length > 0 ? ` (related: ${conflict.relatedIds.join(", ")})` : "";
      lines.push(
        `- **[${conflict.id}]** *(${conflict.tier}, ${conflict.sourceAuthority})*${topic}${related}: ${conflict.preview}`
      );
    }
    lines.push("");
  }

  lines.push("## Unread Active Memories (`access_count = 0`)", "");
  if (report.unreadActiveMemories.length === 0) {
    lines.push("_All active memories have been accessed at least once._", "");
  } else {
    for (const unread of report.unreadActiveMemories) {
      const topic = unread.topicKey ? ` \`${unread.topicKey}\`` : "";
      lines.push(
        `- **[${unread.id}]** *(${unread.tier}, ${unread.tokenCount} tok, updated ${unread.updatedAt.slice(0, 10)})*${topic}: ${unread.preview}`
      );
    }
    lines.push("");
  }

  lines.push("## Supersede Chains", "");
  if (report.supersedeChains.length === 0) {
    lines.push("_No active supersede chains._", "");
  } else {
    for (const chain of report.supersedeChains) {
      const topic = chain.topicKey ? ` \`${chain.topicKey}\`` : "";
      lines.push(
        `- **[${chain.activeId}]** *(${chain.tier})*${topic} supersedes: ${chain.supersededIds.map((id) => `\`${id}\``).join(" -> ")}`
      );
    }
    lines.push("");
  }

  if (options?.includeMermaid) {
    lines.push("## Topology Diagram", "", ...renderMermaidOverview(report), "");
  }

  return lines.join("\n").trimEnd() + "\n";
}

export function formatDiagnosticReport(
  report: DiagnosticReport,
  format: ReportFormat,
  options?: { includeMermaid?: boolean }
): string {
  return format === "json"
    ? JSON.stringify(report, null, 2) + "\n"
    : formatDiagnosticReportMarkdown(report, options);
}
