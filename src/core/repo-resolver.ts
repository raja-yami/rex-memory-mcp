import { LRUCache } from "lru-cache";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ResolvedRepoIdentity } from "../types/memory.js";
import { logger } from "./logger.js";

/**
 * Resolves and normalizes project roots into deterministic, repository-specific `repo_id`s.
 *
 * Windows-hardened:
 * - Resolves real paths (`fs.realpathSync.native` when accessible)
 * - Normalizes path separators to `/` and strips trailing slashes
 * - Enforces lowercase canonical paths on Windows
 *   so `D:\Skill\MyApp` and `d:\skill\myapp\` always map to the exact same `repo_id`.
 */
export class RepoResolver {
  private mcpRootPaths: string[] = [];
  private readonly shareGitWorktrees: boolean;
  private readonly cache = new LRUCache<string, ResolvedRepoIdentity>({ max: 256, ttl: 60_000 });

  constructor(options?: { shareGitWorktrees?: boolean }) {
    this.shareGitWorktrees = options?.shareGitWorktrees ?? false;
  }

  /**
   * Updates workspace roots discovered from the MCP client (`roots/list`).
   */
  public setMcpRoots(urisOrPaths: string[]): void {
    const parsed: string[] = [];
    for (const raw of urisOrPaths) {
      if (!raw) continue;
      try {
        if (raw.startsWith("file://")) {
          parsed.push(fileURLToPath(raw));
        } else {
          parsed.push(raw);
        }
      } catch (err) {
        logger.debug(`Ignoring malformed MCP root URI '${raw}'`, err);
      }
    }
    this.mcpRootPaths = parsed;
    this.cache.clear();
  }

  public resolve(explicitProjectPath?: string): ResolvedRepoIdentity {
    let basePath: string;
    let source: ResolvedRepoIdentity["resolutionSource"];

    if (explicitProjectPath && explicitProjectPath.trim().length > 0) {
      const trimmed = explicitProjectPath.trim();
      basePath = trimmed.startsWith("file://") ? fileURLToPath(trimmed) : trimmed;
      source = "explicit_arg";
    } else if (this.mcpRootPaths.length > 0 && this.mcpRootPaths[0]) {
      basePath = this.mcpRootPaths[0];
      source = "mcp_root";
    } else {
      basePath = process.cwd();
      source = "process_cwd";
    }

    const normalizedInput = normalizeCanonicalPath(basePath);
    const cacheKey = `${source}::${normalizedInput}`;
    const hit = this.cache.get(cacheKey);
    if (hit) return hit;

    const gitInfo = detectGitRootAndRemote(basePath);
    const effectiveRootRaw = gitInfo?.gitRoot ?? path.resolve(basePath);
    const canonicalRoot = normalizeCanonicalPath(effectiveRootRaw);

    const rawFolderName = path.basename(effectiveRootRaw) || "workspace";
    const sharedRemote = this.shareGitWorktrees && gitInfo?.canonicalRemote;
    const slug = sanitizeSlug(sharedRemote ? path.posix.basename(sharedRemote) : rawFolderName);

    const fingerprintSeed =
      this.shareGitWorktrees && gitInfo?.canonicalRemote
        ? `git-remote:${gitInfo.canonicalRemote}`
        : gitInfo?.canonicalRemote
          ? `git-repo:${gitInfo.canonicalRemote}::root:${canonicalRoot}`
          : `local-path:${canonicalRoot}`;

    const shortHash = crypto
      .createHash("sha256")
      .update(fingerprintSeed, "utf8")
      .digest("hex")
      .slice(0, 12);

    const identity: ResolvedRepoIdentity = {
      repoId: `${slug}_${shortHash}`,
      canonicalRoot,
      displayName: rawFolderName,
      gitRemote: gitInfo?.canonicalRemote,
      resolutionSource: source,
    };

    this.cache.set(cacheKey, identity);
    return identity;
  }
}

/**
 * Produces a consistent canonical path across Windows/macOS/Linux.
 */
export function normalizeCanonicalPath(inputPath: string): string {
  let resolved = path.resolve(inputPath);
  try {
    if (fs.existsSync(resolved)) {
      resolved = fs.realpathSync.native(resolved);
    }
  } catch (err) {
    logger.debug(`realpathSync fallback for '${resolved}'`, err);
  }

  let normalized = resolved.replace(/\\/g, "/");
  if (normalized.length > 1 && !/^[a-zA-Z]:\/$/.test(normalized)) {
    normalized = normalized.replace(/\/+$/, "");
  }

  if (process.platform === "win32") {
    normalized = normalized.toLowerCase();
  }

  return normalized;
}

/**
 * Normalizes a relative project file path (`\src\foo\bar.ts` -> `src/foo/bar.ts`).
 */
export function normalizeRelativeFilePath(filePath: string, canonicalRoot?: string): string {
  let cleaned = filePath.trim().replace(/\\/g, "/");
  if (cleaned.includes("\0") || cleaned.split("/").includes("..")) return "";
  if (canonicalRoot) {
    const lowerCleaned =
      process.platform === "win32"
        ? cleaned.toLowerCase()
        : cleaned;
    if (lowerCleaned.startsWith(canonicalRoot + "/")) {
      cleaned = cleaned.slice(canonicalRoot.length + 1);
    }
  }
  cleaned = cleaned.replace(/^\.\/+/, "").replace(/^\/+/, "");
  return cleaned;
}

function sanitizeSlug(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return cleaned || "repo";
}

interface GitDiscovery {
  gitRoot: string;
  canonicalRemote?: string;
}

function detectGitRootAndRemote(startPath: string): GitDiscovery | null {
  let current = path.resolve(startPath);
  try {
    if (fs.existsSync(current) && fs.statSync(current).isFile()) {
      current = path.dirname(current);
    }
  } catch (err) {
    logger.debug(`Failed inspecting path '${current}' during git discovery`, err);
  }

  const startCanonical = normalizeCanonicalPath(current);
  const homeCanonical = normalizeCanonicalPath(os.homedir());
  const tmpCanonical = normalizeCanonicalPath(os.tmpdir());
  const startedInsideTmp =
    startCanonical === tmpCanonical || startCanonical.startsWith(tmpCanonical + "/");

  for (let depth = 0; depth < 25; depth++) {
    const currentCanonical = normalizeCanonicalPath(current);

    if (
      startedInsideTmp &&
      currentCanonical !== tmpCanonical &&
      !currentCanonical.startsWith(tmpCanonical + "/")
    ) {
      break;
    }

    if (
      depth > 0 &&
      (currentCanonical === homeCanonical || currentCanonical === tmpCanonical)
    ) {
      break;
    }

    const dotGit = path.join(current, ".git");
    try {
      if (fs.existsSync(dotGit)) {
        const stat = fs.statSync(dotGit);
        let gitDir = dotGit;
        if (stat.isFile()) {
          const content = fs.readFileSync(dotGit, "utf8").trim();
          const match = /^gitdir:\s*(.+)$/i.exec(content);
          if (match?.[1]) {
            gitDir = path.resolve(current, match[1].trim());
          }
        }
        const commonFile = path.join(gitDir, "commondir");
        const commonDir = fs.existsSync(commonFile)
          ? path.resolve(gitDir, fs.readFileSync(commonFile, "utf8").trim())
          : gitDir;
        const canonicalRemote = readOriginRemoteFromGitConfig(path.join(commonDir, "config"));
        return { gitRoot: current, canonicalRemote };
      }
    } catch (err) {
      logger.debug(`Skipping inaccessible .git candidate at '${dotGit}'`, err);
    }

    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return null;
}

function readOriginRemoteFromGitConfig(configPath: string): string | undefined {
  try {
    if (!fs.existsSync(configPath)) return undefined;
    const raw = fs.readFileSync(configPath, "utf8");
    const originSection = /\[remote\s+"origin"\]([\s\S]*?)(?:\n\[|$)/i.exec(raw);
    const body = originSection?.[1];
    if (!body) return undefined;
    const urlMatch = /^\s*url\s*=\s*(.+)$/m.exec(body);
    if (!urlMatch?.[1]) return undefined;
    return normalizeGitRemoteUrl(urlMatch[1].trim());
  } catch (err) {
    logger.debug(`Unable to read git config at '${configPath}'`, err);
    return undefined;
  }
}

/**
 * Normalizes SSH and HTTPS Git URLs into a common host/path form, retaining non-default ports and path case.
 */
export function normalizeGitRemoteUrl(rawUrl: string): string | undefined {
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;

  const clean = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "").replace(/\.git$/i, "");
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) return clean(trimmed);

  const scpMatch = /^(?:[^@]+@)?([a-zA-Z0-9.-]+):(.+)$/.exec(trimmed);
  if (scpMatch && !trimmed.includes("://")) {
    return scpMatch[1]!.toLowerCase() + "/" + clean(scpMatch[2]!).replace(/^\/+/, "");
  }

  if (URL.canParse(trimmed)) {
    const parsed = new URL(trimmed);
    const host = parsed.host.toLowerCase();
    const repoPath = clean(parsed.pathname).replace(/^\/+/, "");
    return repoPath ? host + "/" + repoPath : host;
  }

  return clean(trimmed);
}
