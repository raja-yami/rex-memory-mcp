import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  checkRegression,
  formatSummaryTable,
  evaluateQueryResult,
  roundTo,
  summarizeQueryResults,
  validateCorpus,
} from "./lib.mjs";

const DEFAULT_MODEL_ID = "Xenova/all-MiniLM-L6-v2";
const DEFAULT_CORPUS_PATH = path.resolve("bench/corpus.json");
const DEFAULT_BASELINE_PATH = path.resolve("bench/baseline.json");
const DIST_ENTRY = path.resolve("dist/index.js");

function parseArgs(argv) {
  const opts = {
    mode: "bm25-only",
    corpusPath: DEFAULT_CORPUS_PATH,
    json: false,
    outPath: null,
    check: false,
    baselinePath: DEFAULT_BASELINE_PATH,
    fromReportPath: null,
    modelsCache: null,
    updateBaseline: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--mode") {
      const next = argv[++i];
      if (!next) throw new Error("--mode requires a value (bm25-only | hybrid | all).");
      opts.mode = next === "onnx" ? "hybrid" : next;
    } else if (arg === "--corpus") {
      const next = argv[++i];
      if (!next) throw new Error("--corpus requires a file path.");
      opts.corpusPath = path.resolve(next);
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--out") {
      const next = argv[++i];
      if (!next) throw new Error("--out requires a file path.");
      opts.outPath = path.resolve(next);
    } else if (arg === "--check") {
      opts.check = true;
      const peek = argv[i + 1];
      if (peek && !peek.startsWith("--")) {
        opts.baselinePath = path.resolve(argv[++i]);
      }
    } else if (arg === "--from-report") {
      const next = argv[++i];
      if (!next) throw new Error("--from-report requires a file path.");
      opts.fromReportPath = path.resolve(next);
    } else if (arg === "--models-cache") {
      const next = argv[++i];
      if (!next) throw new Error("--models-cache requires a directory path.");
      opts.modelsCache = path.resolve(next);
    } else if (arg === "--update-baseline") {
      opts.updateBaseline = true;
      const peek = argv[i + 1];
      if (peek && !peek.startsWith("--")) {
        opts.baselinePath = path.resolve(argv[++i]);
      }
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  if (!["bm25-only", "hybrid", "all"].includes(opts.mode)) {
    throw new Error(`Invalid --mode '${opts.mode}'. Expected bm25-only, hybrid, onnx, or all.`);
  }

  return opts;
}

function defaultHostModelsDir() {
  const override = process.env.REX_MEMORY_DIR?.trim();
  if (override) return path.join(path.resolve(override), "models");
  const home = os.homedir();
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA?.trim() || path.join(home, "AppData", "Local");
    return path.join(localAppData, "rex-memory", "models");
  }
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", "rex-memory", "models");
  }
  const xdgData = process.env.XDG_DATA_HOME?.trim() || path.join(home, ".local", "share");
  return path.join(xdgData, "rex-memory", "models");
}

function seedModelCacheReadOnly(targetModelsDir, modelId, explicitCacheDir) {
  const sourceRoot = explicitCacheDir ?? defaultHostModelsDir();
  const sourceModelDir = path.join(sourceRoot, ...modelId.split("/"));
  if (!fs.existsSync(sourceModelDir)) return false;

  const targetModelDir = path.join(targetModelsDir, ...modelId.split("/"));
  fs.mkdirSync(path.dirname(targetModelDir), { recursive: true });
  fs.cpSync(sourceModelDir, targetModelDir, { recursive: true, force: true });
  return true;
}

function parseToolJson(toolResult, toolName) {
  if (toolResult.isError) {
    throw new Error(`MCP tool '${toolName}' returned error: ${JSON.stringify(toolResult.content)}`);
  }
  const block = toolResult.content.find((c) => c.type === "text");
  if (!block) throw new Error(`MCP tool '${toolName}' returned no text block.`);
  return JSON.parse(block.text);
}

function createStubWorkspace(projectDir, workspaceFiles) {
  for (const relPath of workspaceFiles) {
    const absPath = path.join(projectDir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, `// benchmark placeholder for ${relPath}\n`, "utf8");
  }
}

function buildIngestionBatches(memories) {
  const batches = [];
  let current = [];
  let currentSession = undefined;

  const flush = () => {
    if (current.length > 0) {
      batches.push({ sessionId: currentSession, entries: current });
      current = [];
    }
  };

  for (const mem of memories) {
    const hasSupersedes = Array.isArray(mem.supersedesKeys) && mem.supersedesKeys.length > 0;
    const sessionId = mem.session_id ?? undefined;
    if (hasSupersedes) {
      flush();
      batches.push({ sessionId, entries: [mem] });
      continue;
    }
    if (current.length >= 15 || (current.length > 0 && currentSession !== sessionId)) {
      flush();
    }
    currentSession = sessionId;
    current.push(mem);
  }
  flush();
  return batches;
}

function measureCorpusSymbolStats(dbPath, repoId, explicitSymbolsById, knownNoiseTerms) {
  const noiseLowerSet = new Set(knownNoiseTerms.map((t) => t.toLowerCase()));
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const totalMemories = Number(
      db.prepare("SELECT COUNT(*) AS n FROM memories WHERE repo_id = ?").get(repoId).n
    );
    const activeMemories = Number(
      db.prepare("SELECT COUNT(*) AS n FROM memories WHERE repo_id = ? AND status = 'active'").get(repoId).n
    );
    const supersededMemories = Number(
      db.prepare("SELECT COUNT(*) AS n FROM memories WHERE repo_id = ? AND status = 'superseded'").get(repoId).n
    );
    const activeSymbolEntityLinks = Number(
      db
        .prepare(
          `SELECT COUNT(*) AS n
           FROM memory_entities me
           JOIN entities e ON e.id = me.entity_id
           JOIN memories m ON m.id = me.memory_id
           WHERE m.repo_id = ? AND m.status = 'active' AND e.entity_type = 'symbol'`
        )
        .get(repoId).n
    );
    const totalSymbolEntityLinks = Number(
      db
        .prepare(
          `SELECT COUNT(*) AS n
           FROM memory_entities me
           JOIN entities e ON e.id = me.entity_id
           JOIN memories m ON m.id = me.memory_id
           WHERE m.repo_id = ? AND e.entity_type = 'symbol'`
        )
        .get(repoId).n
    );
    const distinctSymbolEntities = Number(
      db
        .prepare(
          `SELECT COUNT(*) AS n
           FROM entities
           WHERE repo_id = ? AND entity_type = 'symbol'`
        )
        .get(repoId).n
    );

    const activeNoiseRows = db
      .prepare(
        `SELECT e.normalized_name AS name
         FROM memory_entities me
         JOIN entities e ON e.id = me.entity_id
         JOIN memories m ON m.id = me.memory_id
         WHERE m.repo_id = ? AND m.status = 'active' AND e.entity_type = 'symbol'`
      )
      .all(repoId);

    let knownNoiseSymbolLinks = 0;
    for (const row of activeNoiseRows) {
      if (noiseLowerSet.has(String(row.name).toLowerCase())) {
        knownNoiseSymbolLinks++;
      }
    }

    const activeRows = db
      .prepare("SELECT id, symbols_json FROM memories WHERE repo_id = ? AND status = 'active'")
      .all(repoId);

    let autoExtractedTotal = 0;
    for (const row of activeRows) {
      const id = String(row.id);
      const storedSymbols = JSON.parse(String(row.symbols_json || "[]"));
      const explicitLower = new Set((explicitSymbolsById.get(id) ?? []).map((s) => s.toLowerCase()));
      for (const sym of storedSymbols) {
        if (!explicitLower.has(String(sym).toLowerCase())) {
          autoExtractedTotal++;
        }
      }
    }

    const denomActive = activeMemories > 0 ? activeMemories : 1;
    const denomTotal = totalMemories > 0 ? totalMemories : 1;

    return {
      totalMemories,
      activeMemories,
      supersededMemories,
      activeSymbolEntityLinks,
      totalSymbolEntityLinks,
      distinctSymbolEntities,
      knownNoiseSymbolLinks,
      autoExtractedSymbolsTotal: autoExtractedTotal,
      symbolEntitiesPerMemory: roundTo(activeSymbolEntityLinks / denomActive, 4),
      symbolEntitiesPerStoredMemory: roundTo(totalSymbolEntityLinks / denomTotal, 4),
      autoExtractedSymbolsPerMemory: roundTo(autoExtractedTotal / denomActive, 4),
      knownNoiseSymbolsPerMemory: roundTo(knownNoiseSymbolLinks / denomActive, 4),
    };
  } finally {
    db.close();
  }
}

async function waitForOnnxReady(call, warmupDir, timeoutMs = 60_000) {
  await call("memory_retrieve", {
    project_path: warmupDir,
    query: "warmup ONNX embedding initialization",
    max_tokens: 200,
  });

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = await call("memory_status", { project_path: warmupDir });
    const state = status.embeddingEngine?.runtimeState;
    if (state === "ready" && status.embeddingEngine?.loadedInRam === true) {
      return;
    }
    if (state === "error" || state === "disabled") {
      throw new Error(`ONNX embedding engine entered '${state}' state during warmup.`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ONNX embedding engine to become ready.`);
}

export async function runModeBenchmark(mode, corpus, options) {
  const modelId = options.profile?.modelId ?? DEFAULT_MODEL_ID;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `rex-bench-${mode}-`));
  const projectDir = path.join(tempRoot, "bench-project");
  const warmupDir = path.join(tempRoot, "_warmup");
  const dataDir = path.join(tempRoot, "data");
  const modelsDir = path.join(dataDir, "models");
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(warmupDir, { recursive: true });
  fs.mkdirSync(modelsDir, { recursive: true });
  createStubWorkspace(projectDir, corpus.workspaceFiles);

  let client = null;
  try {
    const env = {
      ...process.env,
      REX_MEMORY_DIR: dataDir,
      REX_EMBEDDING_MODE: mode === "hybrid" ? "onnx" : "bm25-only",
      REX_EMBEDDING_PROFILE: options.profile?.id ?? "default",
      REX_EMBEDDING_MODEL: modelId,
      REX_EMBEDDING_DIMS: "384",
      REX_EMBEDDING_IDLE_MS: "300000",
      REX_AUTO_PRUNE_INTERVAL: "10000",
      REX_LOG_LEVEL: "warn",
    };

    if (mode === "hybrid") {
      seedModelCacheReadOnly(modelsDir, modelId, options.modelsCache);
      const warmupRun = spawnSync(process.execPath, [DIST_ENTRY, "--warmup"], {
        env,
        encoding: "utf8",
        timeout: 180_000,
      });
      if (warmupRun.status !== 0) {
        const detail = (warmupRun.stderr || warmupRun.stdout || warmupRun.error?.message || "unknown error").trim();
        throw new Error(`ONNX warmup failed (exit=${warmupRun.status}): ${detail}`);
      }
    }

    client = new Client({ name: "rex-benchmark-runner", version: "1.0.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [DIST_ENTRY],
      cwd: projectDir,
      env,
      stderr: "pipe",
    });
    await client.connect(transport);

    const call = async (name, args = {}) =>
      parseToolJson(await client.callTool({ name, arguments: args }), name);

    if (mode === "hybrid") {
      await waitForOnnxReady(call, warmupDir);
    }

    const keyToId = new Map();
    const idToKey = new Map();
    const explicitSymbolsById = new Map();

    const batches = buildIngestionBatches(corpus.memories);
    for (const batch of batches) {
      const payloadEntries = batch.entries.map((mem) => {
        const entry = {
          content: mem.content,
          tier: mem.tier,
        };
        if (mem.topic_key) entry.topic_key = mem.topic_key;
        if (mem.file_paths) entry.file_paths = mem.file_paths;
        if (mem.symbols) entry.symbols = mem.symbols;
        if (mem.tags) entry.tags = mem.tags;
        if (mem.source_authority) entry.source_authority = mem.source_authority;
        if (Array.isArray(mem.supersedesKeys) && mem.supersedesKeys.length > 0) {
          entry.supersedes_ids = mem.supersedesKeys.map((k) => {
            const resolved = keyToId.get(k);
            if (!resolved) throw new Error(`Missing runtime ID for superseded key '${k}'.`);
            return resolved;
          });
        }
        return entry;
      });

      const storeArgs = {
        project_path: projectDir,
        entries: payloadEntries,
      };
      if (batch.sessionId) storeArgs.session_id = batch.sessionId;

      const storeRes = await call("memory_store", storeArgs);
      if (storeRes.stored.length !== batch.entries.length) {
        throw new Error(`Expected ${batch.entries.length} stored receipts, got ${storeRes.stored.length}.`);
      }

      for (let i = 0; i < batch.entries.length; i++) {
        const mem = batch.entries[i];
        const receipt = storeRes.stored[i];
        keyToId.set(mem.key, receipt.id);
        idToKey.set(receipt.id, mem.key);
        explicitSymbolsById.set(receipt.id, mem.symbols ?? []);
      }
    }

    for (const res of corpus.conflictResolutions ?? []) {
      const args = {
        project_path: projectDir,
        resolution: res.resolution,
        losing_ids: res.losingKeys.map((k) => {
          const id = keyToId.get(k);
          if (!id) throw new Error(`Missing runtime ID for losingKey '${k}'.`);
          return id;
        }),
      };
      if (res.winningKey) {
        const id = keyToId.get(res.winningKey);
        if (!id) throw new Error(`Missing runtime ID for winningKey '${res.winningKey}'.`);
        args.winning_id = id;
      }
      if (res.merged_content) args.merged_content = res.merged_content;
      if (res.merged_tier) args.merged_tier = res.merged_tier;
      if (res.merged_topic_key) args.merged_topic_key = res.merged_topic_key;
      if (res.reason) args.reason = res.reason;

      const resolved = await call("memory_resolve_conflict", args);
      if (res.resolution === "merge" && res.resultKey) {
        if (!resolved.activeId) {
          throw new Error(`Merge conflict resolution '${res.resultKey}' returned no activeId.`);
        }
        keyToId.set(res.resultKey, resolved.activeId);
        idToKey.set(resolved.activeId, res.resultKey);
        explicitSymbolsById.set(resolved.activeId, []);
      }
    }

    await call("memory_prune", {
      project_path: projectDir,
      strategy: "standard",
      dry_run: false,
    });

    const status = await call("memory_status", { project_path: projectDir });
    if (mode === "hybrid") {
      if (status.embeddingEngine?.indexStatus !== "ok") {
        throw new Error(`Expected embedding indexStatus 'ok', got '${status.embeddingEngine?.indexStatus}'.`);
      }
      if (status.pendingEmbeddingsCount !== 0) {
        throw new Error(`Expected 0 pending embeddings in hybrid mode, got ${status.pendingEmbeddingsCount}.`);
      }
    }

    const expectedRetrievalMode = mode === "hybrid" ? "hybrid-onnx-bm25" : "lexical-bm25-graph";
    const queryRecords = [];
    for (const q of corpus.queries) {
      const reqArgs = {
        project_path: projectDir,
        query: q.request.query,
        max_tokens: q.request.max_tokens ?? 1200,
      };
      if (q.request.active_files) reqArgs.active_files = q.request.active_files;
      if (q.request.tiers) reqArgs.tiers = q.request.tiers;
      if (q.request.include_history !== undefined) reqArgs.include_history = q.request.include_history;
      if (q.request.session_id) reqArgs.session_id = q.request.session_id;

      const t0 = performance.now();
      const res = await call("memory_retrieve", reqArgs);
      const elapsedMs = performance.now() - t0;
      if (res.retrievalMode !== expectedRetrievalMode) {
        throw new Error(
          `Query '${q.id}' executed in mode '${res.retrievalMode}', expected '${expectedRetrievalMode}'.`
        );
      }

      const returnedKeys = res.items.map((item) => idToKey.get(item.id) ?? item.id);
      queryRecords.push(evaluateQueryResult(q, returnedKeys, res.tokensUsed, elapsedMs));
    }

    const corpusStats = measureCorpusSymbolStats(
      status.dbPath,
      status.repoId,
      explicitSymbolsById,
      corpus.knownNoiseTerms
    );
    const { splits, byCategory, byDifficulty } = summarizeQueryResults(queryRecords);

    return {
      mode,
      status: "verified",
      retrievalMode: expectedRetrievalMode,
      modelId: mode === "hybrid" ? modelId : null,
      dimensions: mode === "hybrid" ? 384 : null,
      corpusVersion: corpus.corpusVersion,
      recordedAt: new Date().toISOString(),
      corpusStats,
      splits,
      byCategory,
      byDifficulty,
      queries: queryRecords,
    };
  } finally {
    if (client) {
      await client.close();
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const modes = opts.mode === "all" ? ["bm25-only", "hybrid"] : [opts.mode];

  let report;
  if (opts.fromReportPath) {
    report = JSON.parse(fs.readFileSync(opts.fromReportPath, "utf8"));
  } else {
    if (!fs.existsSync(DIST_ENTRY)) {
      throw new Error(`Compiled server not found at ${DIST_ENTRY}. Run 'npm run build' first.`);
    }
    const corpus = JSON.parse(fs.readFileSync(opts.corpusPath, "utf8"));
    const validationErrors = validateCorpus(corpus);
    if (validationErrors.length > 0) {
      throw new Error(`Invalid benchmark corpus:\n- ${validationErrors.join("\n- ")}`);
    }

    const results = {};
    for (const mode of modes) {
      results[mode] = await runModeBenchmark(mode, corpus, opts);
    }

    report = {
      schemaVersion: 1,
      corpusVersion: corpus.corpusVersion,
      generatedAt: new Date().toISOString(),
      modes: results,
    };
  }

  if (opts.outPath) {
    fs.mkdirSync(path.dirname(opts.outPath), { recursive: true });
    fs.writeFileSync(opts.outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  }

  if (opts.updateBaseline) {
    const existing = fs.existsSync(opts.baselinePath)
      ? JSON.parse(fs.readFileSync(opts.baselinePath, "utf8"))
      : { schemaVersion: 1, corpusVersion: report.corpusVersion, modes: {} };

    existing.schemaVersion = 1;
    existing.corpusVersion = report.corpusVersion;
    existing.updatedAt = new Date().toISOString();
    existing.modes = existing.modes ?? {};
    for (const [modeName, modeData] of Object.entries(report.modes)) {
      const { queries: _omitQueries, ...baselineSummary } = modeData;
      existing.modes[modeName] = baselineSummary;
    }

    fs.mkdirSync(path.dirname(opts.baselinePath), { recursive: true });
    fs.writeFileSync(opts.baselinePath, JSON.stringify(existing, null, 2) + "\n", "utf8");
  }

  let checkOutcomes = null;
  if (opts.check) {
    if (!fs.existsSync(opts.baselinePath)) {
      throw new Error(`Baseline file not found: ${opts.baselinePath}`);
    }
    const baseline = JSON.parse(fs.readFileSync(opts.baselinePath, "utf8"));
    checkOutcomes = [];
    const modesToCheck = opts.fromReportPath
      ? Object.keys(report.modes ?? {})
      : modes;
    for (const modeName of modesToCheck) {
      checkOutcomes.push(
        checkRegression(modeName, report.modes?.[modeName], baseline.modes?.[modeName])
      );
    }
  }

  if (opts.json) {
    const output = checkOutcomes ? { ...report, checks: checkOutcomes } : report;
    process.stdout.write(JSON.stringify(output, null, 2) + "\n");
  } else {
    for (const modeData of Object.values(report.modes ?? {})) {
      process.stdout.write(formatSummaryTable(modeData) + "\n\n");
    }
    if (checkOutcomes) {
      for (const outcome of checkOutcomes) {
        if (outcome.ok) {
          process.stdout.write(`REGRESSION CHECK [${outcome.mode}]: PASS\n`);
          for (const c of outcome.comparisons) {
            process.stdout.write(
              `  test.${c.metric}: baseline=${c.baseline.toFixed(4)} current=${c.current.toFixed(4)} ` +
                `(relDrop=${c.relativeDropPct.toFixed(2)}%, queryDrop=${c.queryDrop.toFixed(4)})\n`
            );
          }
          if (outcome.hardTest) {
            const h = outcome.hardTest;
            process.stdout.write(
              `  [info] hard:test (N=${h.queryCount}): ` +
                `R@1 ${h.recallAt1.baseline.toFixed(4)}->${h.recallAt1.current.toFixed(4)}, ` +
                `R@5 ${h.recallAt5.baseline.toFixed(4)}->${h.recallAt5.current.toFixed(4)}, ` +
                `MRR ${h.mrr.baseline.toFixed(4)}->${h.mrr.current.toFixed(4)}\n`
            );
          }
        } else {
          process.stderr.write(`REGRESSION CHECK [${outcome.mode}]: FAIL\n`);
          for (const reason of outcome.reasons) {
            process.stderr.write(`  - ${reason}\n`);
          }
        }
      }
    }
  }

  if (checkOutcomes && checkOutcomes.some((o) => !o.ok)) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((err) => {
  process.stderr.write(`[rex-bench] Error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
