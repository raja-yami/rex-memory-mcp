import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { delay, parseToolJson, registerSourceModules, tempWorkspace } from "./helpers.mjs";
registerSourceModules();
test("Non-blocking ONNX mode serves immediately via BM25 fallback without timing out stdio", async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rex-onnx-nonblock-"));
  const repoDir = path.join(tempRoot, "FastProject");
  const dataDir = path.join(tempRoot, "data");
  fs.mkdirSync(repoDir, { recursive: true });

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve("dist/index.js")],
    env: {
      ...process.env,
      REX_MEMORY_DIR: dataDir,
      REX_EMBEDDING_MODE: "onnx",
    },
    stderr: "pipe",
  });

  const client = new Client({ name: "rex-nonblock-tester", version: "1.0.0" });
  await client.connect(transport);
  t.after(async () => {
    await client.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const startMs = Date.now();
  const storeRes = parseToolJson(
    await client.callTool({
      name: "memory_store",
      arguments: {
        project_path: repoDir,
        entries: [
          {
            content: "Non-blocking ONNX mode defers vector embedding while model initializes in background.",
            tier: "semantic",
            topic_key: "arch.embedding_nonblocking",
          },
        ],
      },
    })
  );
  const elapsedMs = Date.now() - startMs;

  assert.equal(storeRes.stored.length, 1);
  // The proof of "non-blocking" is that the vector is deferred: the model is still loading, so the entry waits as pending.
  assert.equal(storeRes.stored[0].embeddingStatus, "pending", "the store call must not wait for the embedding model");
  // The time bound is only a safety net against a call that hangs or waits for the model download. It is generous
  // because a loaded machine can take several seconds to start the server and answer.
  assert.ok(elapsedMs < 10000, `Expected non-blocking store (<10000ms), took ${elapsedMs}ms`);

  const retrieveRes = parseToolJson(
    await client.callTool({
      name: "memory_retrieve",
      arguments: {
        project_path: repoDir,
        query: "non-blocking ONNX vector embedding background",
        max_tokens: 500,
      },
    })
  );
  assert.equal(retrieveRes.items.length, 1);
  assert.equal(retrieveRes.items[0].topicKey, "arch.embedding_nonblocking");
});

test("ONNX disposal during load releases the late pipeline without publishing ready", async (t) => {
  const { OnnxLocalEmbeddingProvider } = await import("../src/embeddings/onnx-provider.ts");
  const started = Promise.withResolvers();
  const loading = Promise.withResolvers();
  let disposed = 0;
  let ready = 0;
  const provider = new OnnxLocalEmbeddingProvider({
    modelId: "stub", dimensions: 2, modelsDir: tempWorkspace(t), idleTimeoutMs: 10,
    onReady: () => ready++,
    loadRuntime: async () => ({ env: {}, pipeline: () => { started.resolve(); return loading.promise; } }),
  });
  await provider.tryEmbedNonBlocking("start");
  await started.promise;
  const done = provider.dispose();
  loading.resolve({ dispose: () => disposed++ });
  await done;
  await delay(10);
  assert.equal(disposed, 1);
  assert.equal(ready, 0);
  assert.equal(provider.isReady(), false);
  assert.equal(await provider.tryEmbedNonBlocking("ignored"), null);
  assert.equal(provider.getState(), "disabled");
});

test("ONNX idle unload starts after the final overlapping inference", async (t) => {
  const { OnnxLocalEmbeddingProvider } = await import("../src/embeddings/onnx-provider.ts");
  const gate = Promise.withResolvers();
  let disposed = 0;
  const pipe = async (text) => {
    if (text === "slow") await gate.promise;
    return { data: [1, 0] };
  };
  pipe.dispose = () => disposed++;
  const provider = new OnnxLocalEmbeddingProvider({
    modelId: "stub", dimensions: 2, modelsDir: tempWorkspace(t), idleTimeoutMs: 20,
    loadRuntime: async () => ({ env: {}, pipeline: async () => pipe }),
  });
  await provider.warmupBlocking();
  const slow = provider.tryEmbedNonBlocking("slow");
  await provider.tryEmbedNonBlocking("fast");
  await delay(50);
  assert.equal(disposed, 0);
  gate.resolve();
  await slow;
  assert.equal(disposed, 0);
  await delay(50);
  assert.equal(disposed, 1);
  assert.equal(provider.getState(), "unloaded");
  await provider.dispose();
});

test("ONNX load failures back off before a new request retries", async (t) => {
  const { OnnxLocalEmbeddingProvider } = await import("../src/embeddings/onnx-provider.ts");
  let attempts = 0;
  const provider = new OnnxLocalEmbeddingProvider({
    modelId: "stub", dimensions: 2, modelsDir: tempWorkspace(t), idleTimeoutMs: 3000,
    loadRuntime: async () => {
      if (++attempts === 1) throw new Error("temporary");
      return { env: {}, pipeline: async () => async () => ({ data: [1, 0] }) };
    },
  });
  await assert.rejects(provider.warmupBlocking(), /temporary/);
  await provider.tryEmbedNonBlocking("early");
  assert.equal(attempts, 1);
  await delay(1050);
  await provider.tryEmbedNonBlocking("retry");
  await delay(10);
  assert.equal(attempts, 2);
  assert.equal(provider.isReady(), true);
  await provider.dispose();
});

