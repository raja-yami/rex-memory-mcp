import fs from "node:fs";
import path from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig, type RexConfig } from "./config/env.js";
import { installStdioGuard, logger, setLogLevel } from "./core/logger.js";
import { MemoryPipelineOrchestrator } from "./pipeline/orchestrator.js";
import { createRexMcpServer, SERVER_NAME, SERVER_VERSION } from "./server.js";
import type { ExportFormat, ImportMode, ReportFormat } from "./types/memory.js";

// Immediately protect stdout from accidental non-JSON-RPC console output
installStdioGuard();

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));

  if (args.has("--version") || args.has("-v")) {
    process.stderr.write(`${SERVER_NAME} v${SERVER_VERSION}\n`);
    return;
  }

  if (args.has("--help") || args.has("-h")) {
    printHelpToStderr();
    return;
  }

  const config = loadConfig();

  if (args.has("--warmup")) {
    setLogLevel("info");
    const startMs = Date.now();
    process.stderr.write(
      `[rex-memory] Pre-downloading & warming up embedding model '${config.embeddingModel}' in '${config.modelsDir}'...\n`
    );

    const orchestrator = new MemoryPipelineOrchestrator(config);
    try {
      const vec = await orchestrator.embeddingProvider.warmupBlocking();
      const elapsed = Date.now() - startMs;
      process.stderr.write(
        `[rex-memory] Warmup complete in ${elapsed}ms (dimensions=${vec.length}, mode=${orchestrator.embeddingProvider.configuredMode}).\n`
      );
    } finally {
      await orchestrator.shutdown();
    }
    return;
  }

  if (args.has("--reindex")) {
    process.exitCode = await runReindex(config, process.argv.slice(2));
    return;
  }

  if (args.has("--export")) {
    process.exitCode = await runExport(config, process.argv.slice(2));
    return;
  }

  if (args.has("--import")) {
    process.exitCode = await runImport(config, process.argv.slice(2));
    return;
  }

  if (args.has("--map-repos")) {
    process.exitCode = await runMapRepos(config, process.argv.slice(2));
    return;
  }

  if (args.has("--check-integrity")) {
    process.exitCode = await runCheckIntegrity(config, process.argv.slice(2));
    return;
  }

  if (args.has("--report")) {
    process.exitCode = await runReport(config, process.argv.slice(2));
    return;
  }
  const orchestrator = new MemoryPipelineOrchestrator(config);
  const mcpServer = createRexMcpServer(orchestrator);
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const gracefulShutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Received ${signal}; shutting down Rex Memory MCP server...`);
    const shutdown = orchestrator.shutdown();
    try {
      await mcpServer.close();
    } catch (err) {
      logger.debug("Error closing McpServer transport", err);
    }
    try {
      await shutdown;
    } catch (err) {
      logger.debug("Error during orchestrator shutdown", err);
    }
    process.exit(0);
  };

  process.on("SIGINT", () => void gracefulShutdown("SIGINT"));
  process.on("SIGTERM", () => void gracefulShutdown("SIGTERM"));

  process.stdin.once("end", () => void gracefulShutdown("stdin end"));
  process.stdin.once("close", () => void gracefulShutdown("stdin close"));
  mcpServer.server.onclose = () => void gracefulShutdown("transport close");
  await mcpServer.connect(transport);
  logger.info(`${SERVER_NAME} v${SERVER_VERSION} listening on stdio (dataDir=${config.dataDir})`);
}

/**
 * `--reindex [--project <path>]`: rebuilds the vector index of one repository with the configured
 * embedding model. Only reachable from the command line, never through an MCP tool.
 * Returns the process exit code.
 */
async function runReindex(config: RexConfig, argv: string[]): Promise<number> {
  const fail = (message: string): number => {
    process.stderr.write(`[rex-memory] Reindex failed: ${message}\n`);
    return 1;
  };
  if (config.embeddingMode === "bm25-only") {
    return fail("REX_EMBEDDING_MODE is 'bm25-only', so there is no embedding model to rebuild the index with. Set REX_EMBEDDING_MODE=onnx and run again.");
  }
  const flagIndex = argv.indexOf("--project");
  const projectPath = flagIndex >= 0 ? argv[flagIndex + 1] : undefined;
  if (flagIndex >= 0 && (!projectPath || projectPath.startsWith("--"))) {
    return fail("--project needs a path.");
  }
  const orchestrator = new MemoryPipelineOrchestrator(config);
  try {
    process.stderr.write(
      `[rex-memory] Reindexing '${projectPath ?? process.cwd()}' with '${config.embeddingModel}' (${config.embeddingDims} dims) in '${config.dataDir}'...\n`
    );
    const result = await orchestrator.reindexEmbeddings(projectPath);
    process.stderr.write(
      `[rex-memory] Reindex complete for '${result.repoId}': ${result.reindexed} memories embedded` +
      `${result.skipped ? `, ${result.skipped} left pending` : ""}. ` +
      `Index status ${result.previousStatus} -> ok (${result.indexModel}, ${result.indexDimensions} dims).\n`
    );
    return 0;
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  } finally {
    await orchestrator.shutdown();
  }
}

async function runExport(config: RexConfig, argv: string[]): Promise<number> {
  const fail = (message: string): number => {
    process.stderr.write(`[rex-memory] Export failed: ${message}\n`);
    return 1;
  };

  let projectPath: string | undefined;
  let format: ExportFormat = "jsonl";
  let outPath: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--export") continue;
    if (arg === "--project") {
      const next = argv[++i];
      if (!next || next.startsWith("--")) return fail("--project needs a path.");
      projectPath = next;
    } else if (arg === "--format") {
      const next = argv[++i]?.trim().toLowerCase();
      if (next !== "jsonl" && next !== "markdown") {
        return fail("--format must be 'jsonl' or 'markdown'.");
      }
      format = next;
    } else if (arg === "--out") {
      const next = argv[++i];
      if (!next || next.startsWith("--")) return fail("--out needs a file path.");
      outPath = path.resolve(next);
    } else {
      return fail(`Unknown option '${arg}' for --export.`);
    }
  }

  const orchestrator = new MemoryPipelineOrchestrator(config);
  try {
    const exported = await orchestrator.exportMemories({ projectPath, format });
    if (outPath) {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, exported.output, "utf8");
      process.stderr.write(
        `[rex-memory] Exported '${exported.repoId}' (${exported.counts.memories} memories, format=${exported.format}) to '${outPath}'.\n`
      );
    } else {
      process.stdout.write(exported.output);
    }
    return 0;
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  } finally {
    await orchestrator.shutdown();
  }
}

async function runImport(config: RexConfig, argv: string[]): Promise<number> {
  const fail = (message: string): number => {
    process.stderr.write(`[rex-memory] Import failed: ${message}\n`);
    return 1;
  };

  let importPath: string | undefined;
  let projectPath: string | undefined;
  let mode: ImportMode = "merge";
  let confirm = false;
  let allowRepoRemap = false;
  let fromRepoId: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--import") {
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        importPath = path.resolve(argv[++i]!);
      }
    } else if (arg === "--file") {
      const next = argv[++i];
      if (!next || next.startsWith("--")) return fail("--file needs a file path.");
      importPath = path.resolve(next);
    } else if (arg === "--project") {
      const next = argv[++i];
      if (!next || next.startsWith("--")) return fail("--project needs a path.");
      projectPath = next;
    } else if (arg === "--mode") {
      const next = argv[++i]?.trim().toLowerCase();
      if (next !== "merge" && next !== "replace") {
        return fail("--mode must be 'merge' or 'replace'.");
      }
      mode = next;
    } else if (arg === "--confirm") {
      confirm = true;
    } else if (arg === "--allow-repo-remap") {
      allowRepoRemap = true;
    } else if (arg === "--from-repo") {
      const next = argv[++i];
      if (!next || next.startsWith("--")) return fail("--from-repo needs a source repo_id.");
      fromRepoId = next;
    } else {
      return fail(`Unknown option '${arg}' for --import.`);
    }
  }

  if (!importPath) {
    return fail("Specify a JSONL file path after --import <file>.");
  }
  if (!fs.existsSync(importPath)) {
    return fail(`Import file not found: '${importPath}'.`);
  }

  let jsonlContent: string;
  try {
    jsonlContent = fs.readFileSync(importPath, "utf8");
  } catch (err) {
    return fail(`Unable to read '${importPath}': ${err instanceof Error ? err.message : String(err)}`);
  }

  const orchestrator = new MemoryPipelineOrchestrator(config);
  try {
    const result = await orchestrator.importMemories({
      jsonlContent,
      projectPath,
      mode,
      confirm,
      allowRepoRemap,
      fromRepoId,
    });
    process.stdout.write(JSON.stringify(result) + "\n");
    if (!result.ok) {
      for (const lineErr of result.errors.slice(0, 10)) {
        process.stderr.write(`[rex-memory] Line ${lineErr.line}: ${lineErr.message}\n`);
      }
      return 1;
    }
    return 0;
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  } finally {
    await orchestrator.shutdown();
  }
}

async function runMapRepos(config: RexConfig, argv: string[]): Promise<number> {
  const fail = (message: string): number => {
    process.stderr.write(`[rex-memory] Repo mapping failed: ${message}\n`);
    return 1;
  };

  let projectPath: string | undefined;
  let fromRepoId: string | undefined;
  let mode: ImportMode = "merge";
  let confirm = false;
  let deleteSource = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--map-repos") continue;
    if (arg === "--project") {
      const next = argv[++i];
      if (!next || next.startsWith("--")) return fail("--project needs a path.");
      projectPath = next;
    } else if (arg === "--from") {
      const next = argv[++i];
      if (!next || next.startsWith("--")) return fail("--from needs a source repo_id.");
      fromRepoId = next;
    } else if (arg === "--mode") {
      const next = argv[++i]?.trim().toLowerCase();
      if (next !== "merge" && next !== "replace") {
        return fail("--mode must be 'merge' or 'replace'.");
      }
      mode = next;
    } else if (arg === "--confirm") {
      confirm = true;
    } else if (arg === "--delete-source") {
      deleteSource = true;
    } else {
      return fail(`Unknown option '${arg}' for --map-repos.`);
    }
  }

  const orchestrator = new MemoryPipelineOrchestrator(config);
  try {
    if (!fromRepoId) {
      if (deleteSource) {
        return fail("--delete-source requires --from <old_repo_id> and --confirm.");
      }
      const plan = orchestrator.planRepoIdMapping(projectPath);
      process.stdout.write(JSON.stringify(plan, null, 2) + "\n");
      return 0;
    }

    const applied = await orchestrator.applyRepoIdMapping({
      fromRepoId,
      projectPath,
      mode,
      confirm,
      deleteSource,
    });
    process.stdout.write(JSON.stringify(applied, null, 2) + "\n");
    return applied.ok ? 0 : 1;
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  } finally {
    await orchestrator.shutdown();
  }
}

async function runCheckIntegrity(config: RexConfig, argv: string[]): Promise<number> {
  const fail = (message: string): number => {
    process.stderr.write(`[rex-memory] Integrity check failed: ${message}\n`);
    return 1;
  };

  let projectPath: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--check-integrity") continue;
    if (arg === "--project") {
      const next = argv[++i];
      if (!next || next.startsWith("--")) return fail("--project needs a path.");
      projectPath = next;
    } else {
      return fail(`Unknown option '${arg}' for --check-integrity.`);
    }
  }

  const orchestrator = new MemoryPipelineOrchestrator(config);
  try {
    const status = await orchestrator.getStatus(projectPath, { checkIntegrity: true });
    if ("status" in status && status.status === "not_initialized") {
      return fail(`No Rex database exists for '${status.canonicalRoot}' (not_initialized).`);
    }
    const integrity = "integrity" in status ? status.integrity : undefined;
    if (!integrity) {
      return fail("Integrity report unavailable.");
    }
    process.stdout.write(JSON.stringify(integrity, null, 2) + "\n");
    return integrity.ok ? 0 : 1;
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  } finally {
    await orchestrator.shutdown();
  }
}

async function runReport(config: RexConfig, argv: string[]): Promise<number> {
  const fail = (message: string): number => {
    process.stderr.write(`[rex-memory] Report failed: ${message}\n`);
    return 1;
  };

  let projectPath: string | undefined;
  let format: ReportFormat = "markdown";
  let checkLinks = false;
  let includeMermaid = false;
  let outPath: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--report") continue;
    if (arg === "--project") {
      const next = argv[++i];
      if (!next || next.startsWith("--")) return fail("--project needs a path.");
      projectPath = next;
    } else if (arg === "--format") {
      const next = argv[++i]?.trim().toLowerCase();
      if (next !== "markdown" && next !== "json") {
        return fail("--format must be 'markdown' or 'json'.");
      }
      format = next;
    } else if (arg === "--check-links") {
      checkLinks = true;
    } else if (arg === "--mermaid") {
      includeMermaid = true;
    } else if (arg === "--out") {
      const next = argv[++i];
      if (!next || next.startsWith("--")) return fail("--out needs a file path.");
      outPath = path.resolve(next);
    } else {
      return fail(`Unknown option '${arg}' for --report.`);
    }
  }

  const orchestrator = new MemoryPipelineOrchestrator(config);
  try {
    const result = await orchestrator.generateReport({
      projectPath,
      checkLinks,
      format,
      includeMermaid,
    });
    if (outPath) {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, result.output, "utf8");
      process.stderr.write(
        `[rex-memory] Wrote diagnostic report (${result.format}) for '${result.report.repoId}' to '${outPath}'.\n`
      );
    } else {
      process.stdout.write(result.output);
    }
    return 0;
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  } finally {
    await orchestrator.shutdown();
  }
}

function printHelpToStderr(): void {
  process.stderr.write(
    [
      `${SERVER_NAME} v${SERVER_VERSION} — Local-First Dynamic Code Memory MCP Server`,
      "",
      "Usage:",
      "  npx rex-memory-mcp            Start MCP server over stdio transport",
      "  npx rex-memory-mcp --warmup   Pre-download and verify local quantized ONNX embedding model",
      "  npx rex-memory-mcp --reindex  Rebuild the vector index with the configured model (add --project <path>; default: current directory)",
      "  npx rex-memory-mcp --export   Export repository memories read-only (--format jsonl|markdown, optional --project <path> --out <file>)",
      "  npx rex-memory-mcp --import   Import memories from a JSONL export (--import <file> [--mode merge|replace] [--confirm] [--from-repo <id>|--allow-repo-remap])",
      "  npx rex-memory-mcp --map-repos List DBs & propose legacy->new repo_id mappings (add --from <old_id> --confirm to merge safely)",
      "  npx rex-memory-mcp --check-integrity Run read-only SQLite, FTS5, foreign-key, and orphan integrity check",
      "  npx rex-memory-mcp --report   Print deterministic read-only diagnostic summary (--project <path>, --check-links, --format markdown|json, --mermaid, --out <file>)",
      "  npx rex-memory-mcp --version  Print version",
      "  npx rex-memory-mcp --help     Show this help message",
      "",
      "Environment Variables:",
      "  REX_MEMORY_DIR                Custom storage root (default: %LOCALAPPDATA%\\rex-memory on Windows)",
      "  REX_EMBEDDING_MODE            'onnx' (default, non-blocking w/ BM25 fallback) or 'bm25-only'",
      "  REX_EMBEDDING_MODEL           HuggingFace ONNX model ID (default: Xenova/all-MiniLM-L6-v2)",
      "  REX_EMBEDDING_DIMS            Vector dimensions (default: 384)",
      "  REX_EMBEDDING_IDLE_MS         Idle ms before unloading ONNX from RAM (default: 300000)",
      "  REX_AUTO_PRUNE_INTERVAL       Writes per repo before throttled pruning (default: 25)",
      "  REX_SQLITE_BUSY_TIMEOUT_MS    SQLite busy_timeout for multi-window concurrency (default: 5000)",
      "  REX_ALLOWED_ROOTS             Absolute roots (separated by ';' on Windows, ':' elsewhere) a project must be inside of (default: off)",
      "  REX_MAX_AUTHORITY             Highest source_authority a payload may carry: user_explicit | verified_code | agent_inferred (default: no limit)",
      "  REX_LOG_LEVEL                 'debug' | 'info' | 'warn' (default) | 'error' | 'silent'",
      "",
    ].join("\n")
  );
}

main().catch((err) => {
  logger.error("Fatal startup error in rex-memory-mcp", err);
  process.exit(1);
});
