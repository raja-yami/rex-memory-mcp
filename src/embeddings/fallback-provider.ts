import type { EmbeddingRuntimeState, IEmbeddingProvider } from "./interface.js";

/**
 * Zero-RAM lexical-only embedding stub when `REX_EMBEDDING_MODE=bm25-only`.
 * Forces all storage and retrieval paths to rely purely on SQLite FTS5 BM25 + 1-hop Graph.
 */
export class LexicalFallbackEmbeddingProvider implements IEmbeddingProvider {
  public readonly modelId = "bm25-lexical-only";
  public readonly dimensions: number;
  public readonly configuredMode = "bm25-only" as const;

  constructor(dimensions = 384) {
    this.dimensions = dimensions;
  }

  public getState(): EmbeddingRuntimeState {
    return "disabled";
  }

  public isReady(): boolean {
    return false;
  }

  public async tryEmbedNonBlocking(_text: string): Promise<Float32Array | null> {
    return null;
  }

  public async warmupBlocking(): Promise<Float32Array> {
    return new Float32Array(this.dimensions);
  }

  public async dispose(): Promise<void> {
    // Nothing to release
  }
}
