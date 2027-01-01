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
    options: { dtype: "q8"; local_files_only: boolean }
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
  offlineOnly?: boolean;
  queryPrefix?: string;
  documentPrefix?: string;
  onReady?: () => void;
  loadRuntime?: typeof importTransformersRuntime;
}

/**
 * Ultra-lightweight local ONNX quantized (`q8`) embedding provider.
 *
 * Designed for low-RAM machines:
 * 1. Zero cold-start overhead (dynamically imports `@huggingface/transformers` only on demand).
 * 2. Non-blocking interactive calls (`tryEmbedNonBlocking` triggers background load & returns `null`
 *    until ready, avoiding MCP stdio tool timeouts during first-time 23MB model download).
 * 3. Automatic idle unload releases the pipeline after the last inference.
 */
export class OnnxLocalEmbeddingProvider implements IEmbeddingProvider {
  public readonly modelId: string;
  public readonly dimensions: number;
  public readonly configuredMode = "onnx" as const;

  private readonly modelsDir: string;
  private readonly idleTimeoutMs: number;
  private readonly onReadyCallback?: () => void;

  private readonly loadRuntime: typeof importTransformersRuntime;
  private disposed = false;
  private disposal?: Promise<void>;
  private inFlightCount = 0;
  private drained?: () => void;
  private unloading?: Promise<void>;
  private retryAt = 0;
  private retryDelay = 1000;

  private failedOfflineLoad = false;

  public get offlineLoadFailed(): boolean {
    return this.failedOfflineLoad;
  }

  private state: EmbeddingRuntimeState = "unloaded";
  private extractor: RawFeaturePipeline | null = null;
  private loadPromise: Promise<RawFeaturePipeline> | null = null;
  private idleTimer: NodeJS.Timeout | null = null;

  private readonly options: OnnxProviderOptions;

  constructor(options: OnnxProviderOptions) {
    this.options = options;
    this.loadRuntime = options.loadRuntime ?? importTransformersRuntime;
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

  public async tryEmbedNonBlocking(text: string, role?: "query" | "document"): Promise<Float32Array | null> {
    if (this.disposed) return null;
    if (this.state === "ready" && this.extractor) {
      return this.computeVector(this.extractor, text, role);
    }

    if (this.state === "unloaded" || this.state === "error") {
      this.triggerBackgroundLoad();
    }

    return null;
  }

  public async warmupBlocking(): Promise<Float32Array> {
    const pipelineFn = await this.ensureLoaded();
    const vec = await this.computeVector(pipelineFn, "warmup technical memory check");
    if (!vec) {
      throw new Error(`Embedding warmup returned null vector for model ${this.modelId}`);
    }
    return vec;
  }

  public triggerBackgroundLoad(): void {
    if (this.disposed || this.unloading || Date.now() < this.retryAt) return;
    if (this.loadPromise || this.state === "ready" || this.state === "loading") {
      return;
    }
    void this.ensureLoaded().catch((err) => {
      if (!this.disposed) logger.warn(this.options.offlineOnly
        ? "REX_OFFLINE_ONLY: local ONNX cache unavailable or invalid. Continuing in BM25-only mode."
        : "Background ONNX embedding load failed; continuing in BM25 fallback mode.", err);
    });
  }

  private async ensureLoaded(): Promise<RawFeaturePipeline> {
    if (this.unloading) await this.unloading;
    if (this.disposed) throw new Error("ONNX provider disposed");
    if (this.extractor && this.state === "ready") {
      return this.extractor;
    }
    if (this.loadPromise) {
      return this.loadPromise;
    }

    this.state = "loading";
    this.loadPromise = Promise.resolve().then(async () => {
      try {
        fs.mkdirSync(this.modelsDir, { recursive: true });
        const transformers = await this.loadRuntime();
        if (this.disposed) throw new Error("ONNX provider disposed");
        transformers.env.cacheDir = this.modelsDir;
        transformers.env.allowLocalModels = true;
        transformers.env.allowRemoteModels = !this.options.offlineOnly;

        logger.info(`Loading quantized ONNX embedding model '${this.modelId}'...`);
        const pipe = await transformers.pipeline("feature-extraction", this.modelId, {
          dtype: "q8",
          local_files_only: !!this.options.offlineOnly,
        });

        if (this.disposed) {
          await pipe.dispose?.();
          throw new Error("ONNX provider disposed during load");
        }
        this.retryAt = 0;
        this.retryDelay = 1000;
        this.failedOfflineLoad = false;
        this.extractor = pipe;
        this.state = "ready";
        this.touchIdleTimer();
        logger.info(`ONNX embedding model '${this.modelId}' ready.`);

        if (this.onReadyCallback) {
          setImmediate(() => {
            try {
              if (!this.disposed && this.extractor === pipe) this.onReadyCallback?.();
            } catch (cbErr) {
              logger.debug("onReady callback error", cbErr);
            }
          });
        }

        return pipe;
      } catch (err) {
        this.failedOfflineLoad = !this.disposed && !!this.options.offlineOnly;
        this.state = this.disposed ? "disabled" : "error";
        this.retryAt = Date.now() + this.retryDelay;
        this.retryDelay = Math.min(60_000, this.retryDelay * 2);
        this.extractor = null;
        throw err;
      } finally {
        this.loadPromise = null;
      }
    });

    return this.loadPromise;
  }

  private async computeVector(
    pipe: RawFeaturePipeline,
    rawText: string,
    role: "query" | "document" = "document"
  ): Promise<Float32Array | null> {
    if (this.disposed || pipe !== this.extractor) return null;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.inFlightCount++;
    try {
      const truncated = rawText.trim().slice(0, 1100);
      if (!truncated) return null;

      const prefix = role === "query" ? this.options.queryPrefix : this.options.documentPrefix;
      const output = await pipe((prefix ?? "") + truncated, {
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
    } finally {
      if (--this.inFlightCount === 0) {
        this.drained?.();
        this.drained = undefined;
        if (!this.disposed) this.touchIdleTimer();
      }
    }
  }

  private touchIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.disposed && !this.inFlightCount) {
        this.unloading = this.unloadIdleModel().finally(() => { this.unloading = undefined; });
      }
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private async unloadIdleModel(): Promise<void> {
    if (!this.extractor) return;
    logger.debug("Releasing ONNX model " + this.modelId);
    const current = this.extractor;
    this.extractor = null;
    this.state = this.disposed ? "disabled" : "unloaded";
    try {
      await current.dispose?.();
    } catch (err) {
      logger.debug("Error while disposing idle ONNX pipeline", err);
    }
  }

  public dispose(): Promise<void> {
    this.disposed = true;
    this.state = "disabled";
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    return this.disposal ??= this.finishDisposal();
  }

  private async finishDisposal(): Promise<void> {
    await this.loadPromise?.catch(() => {});
    await this.unloading;
    if (this.inFlightCount) {
      await new Promise<void>((resolve) => { this.drained = resolve; });
    }
    await this.unloadIdleModel();
  }
}
