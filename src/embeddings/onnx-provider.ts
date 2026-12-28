import fs from "node:fs";
import { logger } from "../core/logger.js";
import type { EmbeddingRuntimeState, IEmbeddingProvider } from "./interface.js";

interface TensorLike {
  data: Float32Array | number[];
}

interface RawFeaturePipeline {
  (text: string, options: { pooling: "mean"; normalize: boolean }): Promise<TensorLike>;
  dispose?: () => Promise<void> | void;
}

interface TransformersModuleContract {
  env: {
    cacheDir: string;
    allowLocalModels: boolean;
    allowRemoteModels: boolean;
  };
  pipeline: (
    task: "feature-extraction",
    model: string,
    options: { dtype: "q8" }
  ) => Promise<RawFeaturePipeline>;
}

async function importTransformersRuntime(): Promise<TransformersModuleContract> {
  const moduleName: string = "@huggingface/transformers";
  const mod: TransformersModuleContract = await import(moduleName);
  return mod;
}

export interface OnnxProviderOptions {
  modelId: string;
  dimensions: number;
  modelsDir: string;
  idleTimeoutMs: number;
  onReady?: () => void;
}

/**
 * Ultra-lightweight local ONNX quantized (`q8`) embedding provider.
 *
 * Designed for low-RAM machines:
 * 1. Zero cold-start overhead (dynamically imports `@huggingface/transformers` only on demand).
 * 2. Non-blocking interactive calls (`tryEmbedNonBlocking` triggers background load & returns `null`
 *    until ready, avoiding MCP stdio tool timeouts during first-time 23MB model download).
 * 3. Automatic idle unload (`idleTimeoutMs`) frees ~65-90MB RAM when coding pauses.
 */
export class OnnxLocalEmbeddingProvider implements IEmbeddingProvider {
  public readonly modelId: string;
  public readonly dimensions: number;
  public readonly configuredMode = "onnx" as const;

  private readonly modelsDir: string;
  private readonly idleTimeoutMs: number;
  private readonly onReadyCallback?: () => void;

  private state: EmbeddingRuntimeState = "unloaded";
  private extractor: RawFeaturePipeline | null = null;
  private loadPromise: Promise<RawFeaturePipeline> | null = null;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(options: OnnxProviderOptions) {
    this.modelId = options.modelId;
    this.dimensions = options.dimensions;
    this.modelsDir = options.modelsDir;
    this.idleTimeoutMs = options.idleTimeoutMs;
    this.onReadyCallback = options.onReady;
  }

  public getState(): EmbeddingRuntimeState {
    return this.state;
  }

  public isReady(): boolean {
    return this.state === "ready" && this.extractor !== null;
  }

  public async tryEmbedNonBlocking(text: string): Promise<Float32Array | null> {
    if (this.state === "ready" && this.extractor) {
      this.touchIdleTimer();
      return this.computeVector(this.extractor, text);
    }

    if (this.state === "unloaded") {
      this.triggerBackgroundLoad();
    }

    return null;
  }

  public async warmupBlocking(): Promise<Float32Array> {
    const pipelineFn = await this.ensureLoaded();
    this.touchIdleTimer();
    const vec = await this.computeVector(pipelineFn, "warmup technical memory check");
    if (!vec) {
      throw new Error(`Embedding warmup returned null vector for model ${this.modelId}`);
    }
    return vec;
  }

  public triggerBackgroundLoad(): void {
    if (this.loadPromise || this.state === "ready" || this.state === "loading") {
      return;
    }
    void this.ensureLoaded().catch((err) => {
      logger.warn("Background ONNX embedding load failed; continuing in BM25 fallback mode.", err);
    });
  }

  private async ensureLoaded(): Promise<RawFeaturePipeline> {
    if (this.extractor && this.state === "ready") {
      return this.extractor;
    }
    if (this.loadPromise) {
      return this.loadPromise;
    }

    this.state = "loading";
    this.loadPromise = (async () => {
      try {
        fs.mkdirSync(this.modelsDir, { recursive: true });
        const transformers = await importTransformersRuntime();
        transformers.env.cacheDir = this.modelsDir;
        transformers.env.allowLocalModels = true;
        transformers.env.allowRemoteModels = true;

        logger.info(`Loading quantized ONNX embedding model '${this.modelId}'...`);
        const pipe = await transformers.pipeline("feature-extraction", this.modelId, {
          dtype: "q8",
        });

        this.extractor = pipe;
        this.state = "ready";
        this.touchIdleTimer();
        logger.info(`ONNX embedding model '${this.modelId}' ready.`);

        if (this.onReadyCallback) {
          setImmediate(() => {
            try {
              this.onReadyCallback?.();
            } catch (cbErr) {
              logger.debug("onReady callback error", cbErr);
            }
          });
        }

        return pipe;
      } catch (err) {
        this.state = "error";
        this.extractor = null;
        throw err;
      } finally {
        this.loadPromise = null;
      }
    })();

    return this.loadPromise;
  }

  private async computeVector(
    pipe: RawFeaturePipeline,
    rawText: string
  ): Promise<Float32Array | null> {
    try {
      const truncated = rawText.trim().slice(0, 1100);
      if (!truncated) return null;

      const output = await pipe(truncated, {
        pooling: "mean",
        normalize: true,
      });

      const rawData = output.data;
      const vec =
        rawData instanceof Float32Array ? new Float32Array(rawData) : Float32Array.from(rawData);

      if (vec.length !== this.dimensions) {
        logger.warn(
          `Embedding dimension mismatch: expected ${this.dimensions}, received ${vec.length}. Check REX_EMBEDDING_DIMS.`
        );
        return null;
      }

      return vec;
    } catch (err) {
      logger.warn("Failed computing ONNX embedding vector; falling back to BM25.", err);
      return null;
    }
  }

  private touchIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
    }
    this.idleTimer = setTimeout(() => {
      void this.unloadIdleModel();
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private async unloadIdleModel(): Promise<void> {
    if (!this.extractor) return;
    logger.info(
      `Unloading idle ONNX model '${this.modelId}' after ${this.idleTimeoutMs}ms inactivity to free RAM.`
    );
    const current = this.extractor;
    this.extractor = null;
    this.state = "unloaded";
    try {
      await current.dispose?.();
    } catch (err) {
      logger.debug("Error while disposing idle ONNX pipeline", err);
    }
  }

  public async dispose(): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    await this.unloadIdleModel();
  }
}
