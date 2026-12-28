import { LRUCache } from "lru-cache";
import type { MemoryRecord, RetrievalResult } from "../types/memory.js";

interface RepoVersionState {
  dataVersion: number;
  localEpoch: number;
}

/**
 * Per-process in-memory Hot LRU Cache for Working Memory & frequent retrieval queries.
 *
 * Multi-window safe: before serving any read for `repoId`, `syncDataVersion(repoId, dbDataVersion)`
 * verifies SQLite `PRAGMA data_version`. If another IDE window committed changes to `memory.db`,
 * all cached entries for that `repoId` are immediately invalidated.
 */
export class HotMemoryCache {
  private readonly queryCache: LRUCache<string, RetrievalResult>;
  private readonly workingCache: LRUCache<string, MemoryRecord[]>;
  private readonly versionMap = new Map<string, RepoVersionState>();

  private hits = 0;
  private misses = 0;

  constructor(maxItems = 250) {
    this.queryCache = new LRUCache<string, RetrievalResult>({
      max: maxItems,
      ttl: 1000 * 60 * 5, // 5 minutes TTL
    });
    this.workingCache = new LRUCache<string, MemoryRecord[]>({
      max: Math.max(32, Math.floor(maxItems / 4)),
      ttl: 1000 * 60 * 10,
    });
  }

  /**
   * Synchronizes cache coherence against SQLite `PRAGMA data_version`.
   * Returns `true` if cache remained coherent, or `false` if external changes triggered flush.
   */
  public syncDataVersion(repoId: string, currentDataVersion: number): boolean {
    const existing = this.versionMap.get(repoId);
    if (!existing) {
      this.versionMap.set(repoId, { dataVersion: currentDataVersion, localEpoch: 0 });
      return true;
    }

    if (existing.dataVersion !== currentDataVersion) {
      this.invalidateRepo(repoId);
      this.versionMap.set(repoId, {
        dataVersion: currentDataVersion,
        localEpoch: existing.localEpoch + 1,
      });
      return false;
    }

    return true;
  }

  /**
   * Must be called immediately after a local write transaction commits on `repoId`.
   */
  public notifyLocalWrite(repoId: string, postCommitDataVersion: number): void {
    this.invalidateRepo(repoId);
    const prev = this.versionMap.get(repoId);
    this.versionMap.set(repoId, {
      dataVersion: postCommitDataVersion,
      localEpoch: (prev?.localEpoch ?? 0) + 1,
    });
  }

  public getQueryResult(
    repoId: string,
    currentDataVersion: number,
    cacheKey: string
  ): RetrievalResult | undefined {
    this.syncDataVersion(repoId, currentDataVersion);
    const scopedKey = `${repoId}::q::${cacheKey}`;
    const value = this.queryCache.get(scopedKey);
    if (value) {
      this.hits++;
      return { ...value, cacheHit: true };
    }
    this.misses++;
    return undefined;
  }

  public setQueryResult(
    repoId: string,
    currentDataVersion: number,
    cacheKey: string,
    result: RetrievalResult
  ): void {
    this.syncDataVersion(repoId, currentDataVersion);
    const scopedKey = `${repoId}::q::${cacheKey}`;
    this.queryCache.set(scopedKey, result);
  }

  public getWorkingMemories(
    repoId: string,
    currentDataVersion: number,
    sessionKey = "default"
  ): MemoryRecord[] | undefined {
    this.syncDataVersion(repoId, currentDataVersion);
    const scopedKey = `${repoId}::w::${sessionKey}`;
    const value = this.workingCache.get(scopedKey);
    if (value) {
      this.hits++;
      return value;
    }
    this.misses++;
    return undefined;
  }

  public setWorkingMemories(
    repoId: string,
    currentDataVersion: number,
    records: MemoryRecord[],
    sessionKey = "default"
  ): void {
    this.syncDataVersion(repoId, currentDataVersion);
    const scopedKey = `${repoId}::w::${sessionKey}`;
    this.workingCache.set(scopedKey, records);
  }

  public invalidateRepo(repoId: string): void {
    const prefix = `${repoId}::`;
    for (const key of this.queryCache.keys()) {
      if (key.startsWith(prefix)) {
        this.queryCache.delete(key);
      }
    }
    for (const key of this.workingCache.keys()) {
      if (key.startsWith(prefix)) {
        this.workingCache.delete(key);
      }
    }
  }

  public getStats(): { entries: number; hits: number; misses: number; hitRate: number } {
    const total = this.hits + this.misses;
    return {
      entries: this.queryCache.size + this.workingCache.size,
      hits: this.hits,
      misses: this.misses,
      hitRate: total > 0 ? Number((this.hits / total).toFixed(4)) : 0,
    };
  }
}
