import os from "node:os";
import path from "node:path";

export type EmbeddingMode = "onnx" | "bm25-only";

export interface RexConfig {
  /** Root directory storing per-repo SQLite databases and shared ONNX model cache. */
  dataDir: string;
  /** Directory containing `<repo_id>/memory.db`. */
  reposDir: string;
  /** Shared cache directory for `@huggingface/transformers` quantized ONNX models. */
  modelsDir: string;
  /** Embedding execution strategy (`onnx` with non-blocking BM25 fallback, or `bm25-only`). */
  embeddingMode: EmbeddingMode;
  /** HuggingFace ONNX model ID (default: `Xenova/all-MiniLM-L6-v2`, 384 dims). */
  embeddingModel: string;
  /** Vector dimensionality matching `embeddingModel` (default: 384). */
  embeddingDims: number;
  /** Milliseconds of inactivity before unloading ONNX pipeline from RAM (default: 5 min). */
  embeddingIdleTimeoutMs: number;
  /** Maximum active SQLite repository connections kept open simultaneously in LRU pool. */
  maxActiveRepos: number;
  /** Maximum entries in the per-process Hot LRU Cache. */
  hotCacheMaxItems: number;
  /** SQLite busy_timeout in milliseconds for safe multi-window IDE concurrency. */
  sqliteBusyTimeoutMs: number;
  /** SQLite page cache limit in KiB (negative value for PRAGMA cache_size, e.g. -16000 = ~16MB). */
  sqliteCacheSizeKib: number;
  /** Number of write operations per repo before triggering background throttled pruning. */
  autoPruneWriteInterval: number;
  /** Share a single repo_id across git worktrees/clones with the same remote origin URL. */
  shareGitWorktrees: boolean;
}

function resolveDefaultDataDir(): string {
  const override = process.env.REX_MEMORY_DIR?.trim();
  if (override) {
    return path.resolve(override);
  }

  const home = os.homedir();
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA?.trim() || path.join(home, "AppData", "Local");
    return path.join(localAppData, "rex-memory");
  }

  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", "rex-memory");
  }

  const xdgData = process.env.XDG_DATA_HOME?.trim() || path.join(home, ".local", "share");
  return path.join(xdgData, "rex-memory");
}

function parsePositiveInt(raw: string | undefined, fallback: number, min = 1): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}

export function loadConfig(): RexConfig {
  const dataDir = resolveDefaultDataDir();
  const modeRaw = process.env.REX_EMBEDDING_MODE?.trim().toLowerCase();
  const embeddingMode: EmbeddingMode = modeRaw === "bm25-only" ? "bm25-only" : "onnx";

  return {
    dataDir,
    reposDir: path.join(dataDir, "repos"),
    modelsDir: path.join(dataDir, "models"),
    embeddingMode,
    embeddingModel: process.env.REX_EMBEDDING_MODEL?.trim() || "Xenova/all-MiniLM-L6-v2",
    embeddingDims: parsePositiveInt(process.env.REX_EMBEDDING_DIMS, 384, 16),
    embeddingIdleTimeoutMs: parsePositiveInt(process.env.REX_EMBEDDING_IDLE_MS, 300_000, 10_000),
    maxActiveRepos: parsePositiveInt(process.env.REX_MAX_ACTIVE_REPOS, 3, 1),
    hotCacheMaxItems: parsePositiveInt(process.env.REX_HOT_CACHE_MAX_ITEMS, 250, 32),
    sqliteBusyTimeoutMs: parsePositiveInt(process.env.REX_SQLITE_BUSY_TIMEOUT_MS, 5_000, 500),
    sqliteCacheSizeKib: parsePositiveInt(process.env.REX_SQLITE_CACHE_KIB, 16_000, 2_000),
    autoPruneWriteInterval: parsePositiveInt(process.env.REX_AUTO_PRUNE_INTERVAL, 25, 5),
    shareGitWorktrees: process.env.REX_SHARE_WORKTREES?.trim().toLowerCase() === "true",
  };
}
