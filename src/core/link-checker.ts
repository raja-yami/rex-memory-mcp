import fs from "node:fs";
import path from "node:path";
import type { LinkHealthReport } from "../types/memory.js";
import { logger } from "./logger.js";

export const MAX_LINK_CHECK_STATS = 500;
const MAX_PATH_SEGMENTS = 40;

/**
 * Normalizes a stored `file_paths_json` entry for deduplication while preserving original case
 * and retaining malformed/escaping inputs so they are explicitly reported in `missing`.
 */
function normalizeStoredLinkPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  let cleaned = trimmed.replace(/\\/g, "/");
  cleaned = cleaned.replace(/^(?:\.\/)+/, "");
  if (cleaned.length > 1) {
    cleaned = cleaned.replace(/\/+$/, "");
  }
  return cleaned;
}

function resolveRootDirectory(canonicalRoot: string): string | null {
  try {
    const resolved = fs.realpathSync.native(path.resolve(canonicalRoot));
    const st = fs.lstatSync(resolved);
    return st.isDirectory() ? resolved : null;
  } catch (err) {
    logger.debug(`Unable to resolve canonicalRoot '${canonicalRoot}' for check_links`, err);
    return null;
  }
}

function isLexicallyContained(rootReal: string, relPath: string): string[] | null {
  if (!relPath || relPath.includes("\0")) return null;
  if (relPath.startsWith("/") || /^[a-zA-Z]:/.test(relPath) || path.isAbsolute(relPath)) {
    return null;
  }

  const segments = relPath.split("/");
  if (segments.length === 0 || segments.length > MAX_PATH_SEGMENTS) {
    return null;
  }
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === "..") {
      return null;
    }
  }

  const resolvedTarget = path.resolve(rootReal, ...segments);
  const relFromRoot = path.relative(rootReal, resolvedTarget);
  if (!relFromRoot || relFromRoot.startsWith("..") || path.isAbsolute(relFromRoot)) {
    return null;
  }
  return segments;
}

/**
 * Read-only, pure-`fs` health check for file paths stored on active memories (ADR 0004 #4, #6, #7).
 *
 * Security & performance guarantees:
 * - Preserves original case from `memories.file_paths_json` (critical on case-sensitive filesystems).
 * - Deduplicates unique normalized paths before touching the filesystem.
 * - Walks path segments from `canonicalRoot` via `fs.lstatSync`, caching intermediate directories
 *   and rejecting every symlink/junction (`isSymbolicLink()`) without following it, so escaping
 *   directory symlinks/junctions or `..` segments never probe paths outside `canonicalRoot`.
 * - Bounds unique path inspections to `maxStats` (default `500`) and marks partial scans explicitly
 *   via `truncated: true` and `uncheckedCount`.
 */
export function checkLinkHealth(
  canonicalRoot: string,
  rawFilePaths: readonly string[],
  maxStats: number = MAX_LINK_CHECK_STATS
): LinkHealthReport {
  const safeMaxStats = Math.max(1, Math.floor(maxStats));
  const maxTotalLstats = Math.max(safeMaxStats * 4, safeMaxStats);

  const seen = new Set<string>();
  const uniquePaths: string[] = [];
  for (const raw of rawFilePaths) {
    const norm = normalizeStoredLinkPath(raw);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    uniquePaths.push(norm);
  }

  if (uniquePaths.length === 0) {
    return {
      checked: 0,
      missing: [],
      truncated: false,
      uncheckedCount: 0,
    };
  }

  const rootReal = resolveRootDirectory(canonicalRoot);
  const dirCache = new Map<string, "dir" | "invalid">();
  const missing: string[] = [];
  let checked = 0;
  let totalLstats = 0;

  for (const relPath of uniquePaths) {
    if (checked >= safeMaxStats || totalLstats >= maxTotalLstats) {
      break;
    }
    checked++;

    if (!rootReal) {
      missing.push(relPath);
      continue;
    }

    const segments = isLexicallyContained(rootReal, relPath);
    if (!segments) {
      missing.push(relPath);
      continue;
    }

    let curDir = rootReal;
    let validAncestors = true;
    let hitSyscallCap = false;

    for (let i = 0; i < segments.length - 1; i++) {
      curDir = path.join(curDir, segments[i]!);
      const cached = dirCache.get(curDir);
      if (cached === "invalid") {
        validAncestors = false;
        break;
      }
      if (cached === "dir") {
        continue;
      }
      if (totalLstats >= maxTotalLstats) {
        hitSyscallCap = true;
        break;
      }
      totalLstats++;
      try {
        const st = fs.lstatSync(curDir);
        if (!st.isSymbolicLink() && st.isDirectory()) {
          dirCache.set(curDir, "dir");
        } else {
          dirCache.set(curDir, "invalid");
          validAncestors = false;
          break;
        }
      } catch (err) {
        logger.debug(`Ancestor directory lstat failed for '${curDir}'`, err);
        dirCache.set(curDir, "invalid");
        validAncestors = false;
        break;
      }
    }

    if (hitSyscallCap) {
      // Undo counting this unfinished path so checked + uncheckedCount stays exact.
      checked--;
      break;
    }

    if (!validAncestors) {
      missing.push(relPath);
      continue;
    }

    if (totalLstats >= maxTotalLstats) {
      checked--;
      break;
    }

    const leafPath = path.join(curDir, segments[segments.length - 1]!);
    totalLstats++;
    try {
      const leafSt = fs.lstatSync(leafPath);
      if (leafSt.isSymbolicLink() || !leafSt.isFile()) {
        missing.push(relPath);
      }
    } catch (err) {
      logger.debug(`Leaf file lstat failed for '${leafPath}'`, err);
      missing.push(relPath);
    }
  }

  missing.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const uncheckedCount = uniquePaths.length - checked;
  return {
    checked,
    missing,
    truncated: uncheckedCount > 0,
    uncheckedCount,
  };
}
