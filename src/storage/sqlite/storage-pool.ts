import path from "node:path";
import type { RexConfig } from "../../config/env.js";
import { logger } from "../../core/logger.js";
import type { ResolvedRepoIdentity } from "../../types/memory.js";
import type { IMemoryStorageAdapter, IStoragePool } from "../interfaces.js";
import { SqliteStorageAdapter } from "./sqlite-adapter.js";

/**
 * Bounded LRU pool of per-repository SQLite connections.
 *
 * Keeps at most `config.maxActiveRepos` (default: 3) SQLite databases open at once,
 * automatically closing the least-recently-used repository connection when switching across
 * many projects so file handles and SQLite page caches remain strictly bounded.
 */
export class SqliteStoragePool implements IStoragePool {
  private readonly config: RexConfig;
  private readonly activeAdapters = new Map<string, SqliteStorageAdapter>();

  constructor(config: RexConfig) {
    this.config = config;
  }

  public getAdapter(identity: ResolvedRepoIdentity): IMemoryStorageAdapter {
    const existing = this.activeAdapters.get(identity.repoId);
    if (existing) {
      // Refresh LRU insertion order
      this.activeAdapters.delete(identity.repoId);
      this.activeAdapters.set(identity.repoId, existing);
      return existing;
    }

    if (this.activeAdapters.size >= this.config.maxActiveRepos) {
      const oldestKey = this.activeAdapters.keys().next().value;
      if (oldestKey) {
        const oldest = this.activeAdapters.get(oldestKey);
        this.activeAdapters.delete(oldestKey);
        logger.debug(`Evicting idle SQLite connection for repo '${oldestKey}' from LRU pool.`);
        oldest?.close();
      }
    }

    const dbPath = path.join(this.config.reposDir, identity.repoId, "memory.db");
    const adapter = new SqliteStorageAdapter({
      repoId: identity.repoId,
      canonicalRoot: identity.canonicalRoot,
      dbPath,
      embeddingDims: this.config.embeddingDims,
      busyTimeoutMs: this.config.sqliteBusyTimeoutMs,
      cacheSizeKib: this.config.sqliteCacheSizeKib,
    });

    this.activeAdapters.set(identity.repoId, adapter);
    return adapter;
  }

  public closeAll(): void {
    for (const [repoId, adapter] of this.activeAdapters.entries()) {
      try {
        adapter.close();
      } catch (err) {
        logger.debug(`Error closing SQLite adapter for '${repoId}'`, err);
      }
    }
    this.activeAdapters.clear();
  }
}
