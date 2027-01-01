// One fresh process per profile. A pre-populated model cache is required.
import { performance } from "node:perf_hooks";
import { registerSourceModules } from "../tests/helpers.mjs";
registerSourceModules();
const { loadConfig } = await import("../src/config/env.ts");
const { OnnxLocalEmbeddingProvider } = await import("../src/embeddings/onnx-provider.ts");
const c = loadConfig();
const provider = new OnnxLocalEmbeddingProvider({
  ...c.embeddingProfile, modelId: c.embeddingModel, dimensions: c.embeddingDims,
  modelsDir: c.modelsDir, offlineOnly: true, idleTimeoutMs: 60000,
});
const rss = () => process.memoryUsage.rss() / 1048576;
const start = rss();
const begin = performance.now();
try {
  await provider.warmupBlocking();
  const ready = performance.now();
  const loaded = rss();
  for (let i = 0; i < 20; i++) {
    const vector = await provider.tryEmbedNonBlocking(
      i % 2 ? "Bagaimana cara menyimpan data pengguna?" : "Store project data in a local SQLite database.",
      i % 2 ? "query" : "document"
    );
    if (vector?.length !== c.embeddingDims || !vector.every(Number.isFinite)) throw Error("Invalid embedding");
  }
  const meanMs = (performance.now() - ready) / 20;
  const end = rss();
  process.stdout.write(JSON.stringify({ model: c.embeddingModel, start, loaded, end, delta: end - start,
    peak: process.resourceUsage().maxRSS / 1024, loadAndFirstMs: ready - begin, meanMs }) + "\n");
} finally {
  await provider.dispose();
}
