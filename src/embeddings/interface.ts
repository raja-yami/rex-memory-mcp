export type EmbeddingRuntimeState =
  | "unloaded"
  | "loading"
  | "ready"
  | "disabled"
  | "error";

/**
 * Pluggable embedding provider contract (Local ONNX q8, BM25-only null provider,
 * or future Cloud API embedding provider).
 */
export interface IEmbeddingProvider {
  readonly modelId: string;
  readonly dimensions: number;
  readonly configuredMode: "onnx" | "bm25-only";

  readonly offlineLoadFailed?: boolean;

  getState(): EmbeddingRuntimeState;
  isReady(): boolean;

  /**
   * Non-blocking embedding generation for interactive MCP tool calls:
   * - If the model is already loaded in RAM, computes and returns the normalized Float32Array.
   * - If the model is unloaded, triggers background initialization without awaiting download/load
   *   and immediately returns `null` so callers seamlessly serve/index via BM25 fallback.
   */
  tryEmbedNonBlocking(text: string, role?: "query" | "document"): Promise<Float32Array | null>;

  /**
   * Blocking model download + initialization used by `--warmup` CLI and background backfill.
   */
  warmupBlocking(): Promise<Float32Array>;

  /**
   * Releases underlying native/WASM buffers and clears idle timers.
   */
  dispose(): Promise<void>;
}
