import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config/env.js";
import { installStdioGuard, logger, setLogLevel } from "./core/logger.js";
import { MemoryPipelineOrchestrator } from "./pipeline/orchestrator.js";
import { createRexMcpServer, SERVER_NAME, SERVER_VERSION } from "./server.js";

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

function printHelpToStderr(): void {
  process.stderr.write(
    [
      `${SERVER_NAME} v${SERVER_VERSION} — Local-First Dynamic Code Memory MCP Server`,
      "",
      "Usage:",
      "  npx rex-memory-mcp            Start MCP server over stdio transport",
      "  npx rex-memory-mcp --warmup   Pre-download and verify local quantized ONNX embedding model",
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
      "  REX_LOG_LEVEL                 'debug' | 'info' | 'warn' (default) | 'error' | 'silent'",
      "",
    ].join("\n")
  );
}

main().catch((err) => {
  logger.error("Fatal startup error in rex-memory-mcp", err);
  process.exit(1);
});
