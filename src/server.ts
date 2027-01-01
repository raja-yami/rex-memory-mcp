import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { RootsListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { logger } from "./core/logger.js";
import { checkSecret } from "./core/secret-guard.js";
import { RexError } from "./core/trust.js";
import type { MemoryPipelineOrchestrator } from "./pipeline/orchestrator.js";
import {
  languageSchemas,
  MemoryPruneToolSchema,
  MemoryStatusToolSchema,
} from "./types/schemas.js";

export const SERVER_NAME = "rex-memory-mcp";
export const SERVER_VERSION = "0.5.0";

export function createRexMcpServer(orchestrator: MemoryPipelineOrchestrator): McpServer {
  const multilingual = orchestrator.config.embeddingMode === "onnx"
    && orchestrator.config.embeddingProfile.id === "multilingual-e5-small";
  const fallbackGuidance = multilingual
    ? " If retrieval reports a keyword-only fallback or index mismatch notice, include exact inflected forms or English terms."
    : "";
  const language = multilingual ? "Indonesian, English or mixed language" : "technical English";
  const { MemoryStoreToolSchema, MemoryRetrieveToolSchema, MemoryResolveConflictToolSchema } = languageSchemas(multilingual);
  const mcpServer = new McpServer(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
    },
    {
      instructions:
        "Local-first dynamic project memory isolated per repository. Always store facts and query memories in concise " + language + " (<= 180 tokens per entry)" + (multilingual ? "" : " regardless of chat language") + ". Use topic_key on architectural decisions so plan revisions automatically supersede outdated entries." + fallbackGuidance,
    }
  );

  // Sync workspace roots advertised by the MCP host client for zero-config repo isolation
  const syncClientRoots = async (): Promise<void> => {
    try {
      const caps = mcpServer.server.getClientCapabilities();
      if (!caps?.roots) return;
      const rootsResult = await mcpServer.server.listRoots();
      const uris = (rootsResult.roots ?? []).map((r) => r.uri);
      orchestrator.repoResolver.setMcpRoots(uris);
      logger.debug("Synchronized MCP client workspace roots", uris);
    } catch (err) {
      logger.debug("MCP client roots discovery unavailable; falling back to explicit path / cwd.", err);
    }
  };

  mcpServer.server.oninitialized = () => {
    void syncClientRoots();
  };

  mcpServer.server.setNotificationHandler(RootsListChangedNotificationSchema, async () => {
    await syncClientRoots();
  });

  // --- Tool 1: memory_store ---
  mcpServer.registerTool(
    "memory_store",
    {
      title: "Store Project Memories",
      description:
        "Ingest 1-20 structured project memories across 4 layers (working, episodic, semantic, procedural) with automatic deduplication, topic_key superseding, and conflict detection. Write all content in concise " + language + ".",
      inputSchema: MemoryStoreToolSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        if (orchestrator.config.blockSecrets) {
          for (const [i, entry] of args.entries.entries()) {
            checkSecret(`entries[${i}].topic`, entry.topic);
            checkSecret(`entries[${i}].reasoning`, entry.reasoning);
          }
        }
        const result = await orchestrator.storeBatch({
          projectPath: args.project_path,
          sessionId: args.session_id,
          entries: args.entries.map((e) => ({
            content: e.content,
            tier: e.tier,
            topicKey: e.topic_key,
            filePaths: e.file_paths,
            symbols: e.symbols,
            tags: e.tags,
            sourceAuthority: e.source_authority,
            supersedesIds: e.supersedes_ids,
            ttlHours: e.ttl_hours,
          })),
        });

        return formatJsonToolResponse(result);
      } catch (err) {
        return formatErrorToolResponse("memory_store", err);
      }
    }
  );

  // --- Tool 2: memory_retrieve ---
  mcpServer.registerTool(
    "memory_retrieve",
    {
      title: "Retrieve Relevant Project Memories",
      description:
        "Two-stage hybrid retrieval (vector KNN + BM25 + 1-hop file/symbol graph) isolated to the active repository and strictly bounded by max_tokens. Formulate query in concise " + language + ". When candidates are omitted (`omittedCount > 0`), the response includes optional `tokensIfAll` estimating the budget needed for all candidates (absent when `omittedCount === 0`). If the vector index does not match the configured embedding model, vector search is off and the result carries a `notice` explaining how to fix it. A failed offline model load also carries a notice when the response budget allows." + fallbackGuidance,
      inputSchema: MemoryRetrieveToolSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const result = await orchestrator.retrieve({
          query: args.query,
          projectPath: args.project_path,
          activeFiles: args.active_files,
          tiers: args.tiers,
          maxTokens: args.max_tokens ?? 1200,
          includeHistory: args.include_history ?? false,
          sessionId: args.session_id,
        });

        return formatJsonToolResponse(result);
      } catch (err) {
        return formatErrorToolResponse("memory_retrieve", err);
      }
    }
  );

  // --- Tool 3: memory_resolve_conflict ---
  mcpServer.registerTool(
    "memory_resolve_conflict",
    {
      title: "Resolve Conflicting or Outdated Memories",
      description:
        "Reconcile conflicting memories or explicitly supersede outdated plans when project requirements change, preserving full audit history.",
      inputSchema: MemoryResolveConflictToolSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const result = await orchestrator.resolveConflict({
          projectPath: args.project_path,
          winningId: args.winning_id,
          losingIds: args.losing_ids,
          resolution: args.resolution,
          mergedContent: args.merged_content,
          mergedTier: args.merged_tier,
          mergedTopicKey: args.merged_topic_key,
          reason: args.reason,
        });

        return formatJsonToolResponse(result);
      } catch (err) {
        return formatErrorToolResponse("memory_resolve_conflict", err);
      }
    }
  );

  // --- Tool 4: memory_prune ---
  mcpServer.registerTool(
    "memory_prune",
    {
      title: "Prune & Consolidate Repository Memories",
      description:
        "Run TTL cleanup, content-hash deduplication, pending vector backfill, episodic decay pruning, or discover episodic clusters ready for semantic consolidation. With dry_run=false it archives memories and writes to the database, so this tool is not read-only. With dry_run=true it only counts what would change, through a read-only connection: it writes nothing, creates no database, and does not migrate one.",
      inputSchema: MemoryPruneToolSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const result = await orchestrator.prune({
          projectPath: args.project_path,
          strategy: args.strategy ?? "standard",
          dryRun: args.dry_run ?? false,
        });

        return formatJsonToolResponse(result);
      } catch (err) {
        return formatErrorToolResponse("memory_prune", err);
      }
    }
  );

  // --- Tool 5: memory_status ---
  mcpServer.registerTool(
    "memory_status",
    {
      title: "Inspect Repository Memory Status",
      description:
        "Read-only: never creates, migrates or writes a database. Inspect active repository ID, isolated SQLite database stats, counts per memory tier, Hot LRU cache hit rate, unresolved conflict count, and ONNX/BM25 embedding runtime state. A repository without a database returns status=not_initialized, and a database still at schema version 2 reports migrationPending. When the vector index does not match the configured embedding model, the result carries a `notice` explaining how to fix it. Failed offline model loads also carry a notice. Pass `check_links: true` for an advisory read-only scan of up to 500 unique active file links (`linkHealth`), or `check_integrity: true` for a read-only SQLite, FTS5, foreign-key, and orphan integrity check (`integrity`).",
      inputSchema: MemoryStatusToolSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const status = await orchestrator.getStatus(args.project_path, {
          checkLinks: args.check_links ?? false,
          checkIntegrity: args.check_integrity ?? false,
        });
        return formatJsonToolResponse(status);
      } catch (err) {
        return formatErrorToolResponse("memory_status", err);
      }
    }
  );

  // --- Resource 1: memory://current/overview ---
  mcpServer.registerResource(
    "current-repo-memory-overview",
    "memory://current/overview",
    {
      title: "Current Repository Memory Overview",
      description:
        "Compact snapshot of active procedural coding rules, core semantic architecture facts, and current session working focus.",
      mimeType: "application/json",
    },
    async (uri) => {
      const snapshot = await orchestrator.getOverviewSnapshot();
      const compact = {
        repo_id: snapshot.repoId,
        root: snapshot.canonicalRoot,
        procedural: snapshot.proceduralRules.map((r) => ({
          id: r.id,
          topic: r.topicKey,
          content: r.content,
        })),
        semantic: snapshot.semanticHighlights.map((r) => ({
          id: r.id,
          topic: r.topicKey,
          content: r.content,
          files: r.filePaths,
        })),
        working: snapshot.workingFocus.map((r) => ({
          id: r.id,
          content: r.content,
          updated_at: r.updatedAt,
        })),
      };

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(compact, null, 2),
          },
        ],
      };
    }
  );

  // --- Resource 2: memory://current/conflicts ---
  mcpServer.registerResource(
    "current-repo-unresolved-conflicts",
    "memory://current/conflicts",
    {
      title: "Current Repository Unresolved Memory Conflicts",
      description:
        "Active memories flagged with potential contradictions awaiting clarification or memory_resolve_conflict.",
      mimeType: "application/json",
    },
    async (uri) => {
      const report = await orchestrator.getUnresolvedConflicts();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(
              {
                repo_id: report.repoId,
                count: report.conflicts.length,
                items: report.conflicts.map((c) => ({
                  id: c.id,
                  tier: c.tier,
                  topic_key: c.topicKey,
                  authority: c.sourceAuthority,
                  content: c.content,
                  files: c.filePaths,
                  updated_at: c.updatedAt,
                })),
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  return mcpServer;
}

function formatJsonToolResponse(payload: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload),
      },
    ],
  };
}

function formatErrorToolResponse(toolName: string, err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  const code = err instanceof RexError ? err.code : undefined;
  logger.error(`Tool '${toolName}' failed`, err);
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(code ? { error: message, tool: toolName, code } : { error: message, tool: toolName }),
      },
    ],
  };
}
