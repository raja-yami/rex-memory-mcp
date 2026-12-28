import { LRUCache } from "lru-cache";
import type { RetrievalResult } from "../types/memory.js";
import type { IMemoryStorageAdapter } from "./interfaces.js";

type Connection = Pick<IMemoryStorageAdapter, "repoId" | "connectionGeneration">;
interface CachedQuery {
  result: RetrievalResult;
  expiresAt: number;
}

const QUERY_TTL = 5 * 60_000;

/** SQLite data_version values are comparable only within one open connection. */
export class HotMemoryCache {
  private readonly queryCache: LRUCache<string, CachedQuery>;
  private readonly versionMap = new Map<string, { generation: number; version: number }>();
  private hits = 0;
  private misses = 0;

  constructor(maxItems = 250) {
    this.queryCache = new LRUCache({ max: maxItems, ttl: QUERY_TTL });
  }

  public syncDataVersion({ repoId, connectionGeneration }: Connection, version: number): void {
    const prior = this.versionMap.get(repoId);
    if (prior?.generation === connectionGeneration && prior.version === version) return;
    if (prior) this.invalidateRepo(repoId);
    this.versionMap.set(repoId, { generation: connectionGeneration, version });
  }

  private key(connection: Connection, query: string): string {
    return `${connection.repoId}::${connection.connectionGeneration}::${query}`;
  }

  public getQueryResult(connection: Connection, version: number, query: string): RetrievalResult | undefined {
    this.syncDataVersion(connection, version);
    const key = this.key(connection, query);
    const entry = this.queryCache.get(key);
    if (entry && entry.expiresAt > Date.now()) {
      this.hits++;
      return { ...entry.result, cacheHit: true };
    }
    if (entry) this.queryCache.delete(key);
    this.misses++;
    return undefined;
  }

  public setQueryResult(
    connection: Connection, version: number, query: string, result: RetrievalResult, expiresAt: number
  ): void {
    this.syncDataVersion(connection, version);
    const ttl = Math.min(QUERY_TTL, expiresAt - Date.now());
    if (ttl > 0) this.queryCache.set(this.key(connection, query), { result, expiresAt }, { ttl });
  }

  public invalidateRepo(repoId: string): void {
    this.versionMap.delete(repoId);
    const prefix = repoId + "::";
    for (const key of [...this.queryCache.keys()]) {
      if (key.startsWith(prefix)) this.queryCache.delete(key);
    }
  }

  public getStats() {
    const total = this.hits + this.misses;
    return {
      entries: this.queryCache.size,
      hits: this.hits,
      misses: this.misses,
      hitRate: total > 0 ? Number((this.hits / total).toFixed(4)) : 0,
    };
  }
}
