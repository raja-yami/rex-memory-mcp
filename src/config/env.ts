import { resolveProfile, type EmbeddingProfile } from "../embeddings/profiles.js";
import os from "node:os";
import path from "node:path";
import { AUTHORITY_LEVELS } from "../core/trust.js";
import type { SourceAuthority } from "../types/memory.js";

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
  embeddingProfile: EmbeddingProfile;
  offlineOnly: boolean;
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
  /** Absolute roots that `project_path` must be inside of (`REX_ALLOWED_ROOTS`). Empty means no restriction. */
  allowedRoots: string[];
  /** Highest `source_authority` a payload may carry (`REX_MAX_AUTHORITY`). Undefined means no limit. */
  maxAuthority?: SourceAuthority;
  /** Opt-in bounded 2-hop `WITH RECURSIVE` retrieval graph expansion (`REX_ENABLE_2HOP`). Off by default. */
  enableGraph2Hop: boolean;
  blockSecrets: boolean;
  /** Maximum retained automatic pre-migration database backups per repository (`REX_MAX_BACKUPS`, default: 5). */
  maxBackups: number;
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

/**
 * Parses `REX_ALLOWED_ROOTS`: absolute paths separated by `path.delimiter` (`;` on Windows, `:` elsewhere).
 * Unset or empty means the restriction is off. A relative entry stops the server at start instead of
 * being read against whatever the working directory happens to be.
 */
export function parseAllowedRoots(raw: string | undefined): string[] {
  if (!raw) return [];
  const roots: string[] = [];
  for (const part of raw.split(path.delimiter)) {
    const entry = part.trim();
    if (!entry) continue;
    if (!path.isAbsolute(entry)) {
      throw new Error(
        `Invalid REX_ALLOWED_ROOTS entry '${entry}': it is not an absolute path. ` +
          `List absolute paths separated by '${path.delimiter}', or unset REX_ALLOWED_ROOTS to turn the restriction off.`
      );
    }
    roots.push(entry);
  }
  return roots;
}

/**
 * Parses `REX_MAX_AUTHORITY`. Unset or empty means no limit. Any other value that is not an
 * authority level stops the server at start, so a typo never turns the limit off by accident.
 */
export function parseMaxAuthority(raw: string | undefined): SourceAuthority | undefined {
  const value = raw?.trim().toLowerCase();
  if (!value) return undefined;
  const level = AUTHORITY_LEVELS.find((candidate) => candidate === value);
  if (!level) {
    throw new Error(
      `Invalid REX_MAX_AUTHORITY '${raw?.trim()}'. Use one of: ${AUTHORITY_LEVELS.join(", ")} ` +
        `(highest to lowest), or unset it for no limit.`
    );
  }
  return level;
}

export function parseBooleanFlag(raw: string | undefined): boolean {
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

export function loadConfig(): RexConfig {
  const dataDir = resolveDefaultDataDir();
  const embeddingProfile = resolveProfile(process.env.REX_EMBEDDING_PROFILE);
  const embeddingModel = process.env.REX_EMBEDDING_MODEL?.trim() || embeddingProfile.modelId;
  if (embeddingModel.includes("#profile=")) throw new Error("Reserved #profile= in REX_EMBEDDING_MODEL");
  const rawDims = process.env.REX_EMBEDDING_DIMS?.trim();
  const embeddingDims = rawDims ? Number(rawDims) : embeddingProfile.dimensions;
  if ((rawDims && !/^\d+$/.test(rawDims)) || !Number.isSafeInteger(embeddingDims) || embeddingDims < 16) {
    throw new Error("Invalid REX_EMBEDDING_DIMS. Expected an integer >= 16.");
  }
  const modeRaw = process.env.REX_EMBEDDING_MODE?.trim().toLowerCase();
  const embeddingMode: EmbeddingMode = modeRaw === "bm25-only" ? "bm25-only" : "onnx";

  return {
    dataDir,
    reposDir: path.join(dataDir, "repos"),
    modelsDir: path.join(dataDir, "models"),
    embeddingMode,
    embeddingProfile, embeddingModel, embeddingDims,
    offlineOnly: parseBooleanFlag(process.env.REX_OFFLINE_ONLY),
    embeddingIdleTimeoutMs: parsePositiveInt(process.env.REX_EMBEDDING_IDLE_MS, 300_000, 10_000),
    maxActiveRepos: parsePositiveInt(process.env.REX_MAX_ACTIVE_REPOS, 3, 1),
    hotCacheMaxItems: parsePositiveInt(process.env.REX_HOT_CACHE_MAX_ITEMS, 250, 32),
    sqliteBusyTimeoutMs: parsePositiveInt(process.env.REX_SQLITE_BUSY_TIMEOUT_MS, 5_000, 500),
    sqliteCacheSizeKib: parsePositiveInt(process.env.REX_SQLITE_CACHE_KIB, 16_000, 2_000),
    autoPruneWriteInterval: parsePositiveInt(process.env.REX_AUTO_PRUNE_INTERVAL, 25, 5),
    shareGitWorktrees: process.env.REX_SHARE_WORKTREES?.trim().toLowerCase() === "true",
    allowedRoots: parseAllowedRoots(process.env.REX_ALLOWED_ROOTS),
    maxAuthority: parseMaxAuthority(process.env.REX_MAX_AUTHORITY),
    blockSecrets: parseBooleanFlag(process.env.REX_BLOCK_SECRETS),
    enableGraph2Hop: parseBooleanFlag(process.env.REX_ENABLE_2HOP),
    maxBackups: parsePositiveInt(process.env.REX_MAX_BACKUPS, 5, 1),
  };
}
