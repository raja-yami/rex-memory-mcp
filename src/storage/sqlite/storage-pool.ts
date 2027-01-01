import { indexIdentity } from "../../embeddings/profiles.js";
import fs from "node:fs";
import path from "node:path";
import type { RexConfig } from "../../config/env.js";
import { logger } from "../../core/logger.js";
import type { ResolvedRepoIdentity } from "../../types/memory.js";
import type { IMemoryStorageAdapter, IStoragePool } from "../interfaces.js";
import { SqliteStorageAdapter } from "./sqlite-adapter.js";

interface Entry {
  adapter: SqliteStorageAdapter;
  leases: number;
}

/** Bounded LRU. When every slot is leased, wait instead of closing a live handle. */
export class SqliteStoragePool implements IStoragePool {
  private readonly active = new Map<string, Entry>();
  private readonly waiters = new Set<() => void>();
  private closed = false;
  private readonly config: RexConfig;
  private readonly onEvict: (repoId: string) => void;

  constructor(config: RexConfig, onEvict: (repoId: string) => void = () => {}) {
    this.config = config;
    this.onEvict = onEvict;
  }

  private databasePath(repoId: string): string {
    return path.join(this.config.reposDir, repoId, "memory.db");
  }

  public hasDatabase(identity: ResolvedRepoIdentity): boolean {
    return fs.existsSync(this.databasePath(identity.repoId));
  }

  /**
   * Runs `use` on a short-lived read-only adapter. It is not pooled: it takes no pool slot, never
   * migrates or creates anything, and is closed as soon as `use` settles. Throws if no database exists.
   */
  public async withReadOnlyAdapter<T>(
    identity: ResolvedRepoIdentity,
    use: (adapter: IMemoryStorageAdapter) => T | Promise<T>
  ): Promise<T> {
    if (this.closed) throw new Error("Storage pool is closed");
    const adapter = new SqliteStorageAdapter({
      repoId: identity.repoId, canonicalRoot: identity.canonicalRoot,
      dbPath: this.databasePath(identity.repoId),
      embeddingDims: this.config.embeddingDims,
      embeddingModel: indexIdentity(this.config),
      busyTimeoutMs: this.config.sqliteBusyTimeoutMs,
      cacheSizeKib: this.config.sqliteCacheSizeKib,
      readOnly: true,
    });
    try {
      return await use(adapter);
    } finally {
      try {
        adapter.close();
      } catch (err) {
        logger.warn("Error closing read-only SQLite adapter", err);
      }
    }
  }

  private tryAcquire(identity: ResolvedRepoIdentity): Entry | undefined {
    if (this.closed) throw new Error("Storage pool is closed");
    const { repoId, canonicalRoot } = identity;
    let entry = this.active.get(repoId);
    if (!entry) {
      if (this.active.size >= this.config.maxActiveRepos) {
        const idle = [...this.active.values()].find((slot) => !slot.leases);
        if (!idle) return undefined;
        this.evict(idle.adapter);
      }
      const adapter = new SqliteStorageAdapter({
        repoId, canonicalRoot,
        dbPath: this.databasePath(repoId),
        embeddingDims: this.config.embeddingDims,
        embeddingModel: indexIdentity(this.config),
        busyTimeoutMs: this.config.sqliteBusyTimeoutMs,
        cacheSizeKib: this.config.sqliteCacheSizeKib,
        maxBackups: this.config.maxBackups,
      });
      entry = { adapter, leases: 0 };
    }
    this.active.delete(repoId);
    this.active.set(repoId, entry);
    entry.leases++;
    return entry;
  }

  public async withAdapter<T>(
    identity: ResolvedRepoIdentity,
    use: (adapter: IMemoryStorageAdapter) => T | Promise<T>
  ): Promise<T> {
    let entry;
    while (!(entry = this.tryAcquire(identity))) {
      await new Promise<void>((resume) => this.waiters.add(resume));
    }
    try {
      return await use(entry.adapter);
    } finally {
      if (--entry.leases === 0) {
        if (this.closed) this.evict(entry.adapter);
        this.wakeWaiters();
      }
    }
  }

  private wakeWaiters(): void {
    for (const resume of this.waiters) resume();
    this.waiters.clear();
  }

  private evict(adapter: SqliteStorageAdapter): void {
    this.active.delete(adapter.repoId);
    this.onEvict(adapter.repoId);
    try {
      adapter.close();
    } catch (err) {
      logger.warn("Error closing SQLite adapter", err);
    }
  }

  public closeAll(): void {
    this.closed = true;
    this.wakeWaiters();
    for (const entry of this.active.values()) {
      if (!entry.leases) this.evict(entry.adapter);
    }
  }
}
