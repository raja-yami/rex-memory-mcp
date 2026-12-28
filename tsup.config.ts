import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  target: "node22",
  platform: "node",
  outDir: "dist",
  clean: true,
  sourcemap: true,
  dts: false,
  splitting: false,
  shims: false,
  // CRITICAL for built-in `node:sqlite`: Node.js mandates the `node:` prefix for `node:sqlite`.
  removeNodeProtocol: false,
  banner: {
    js: "#!/usr/bin/env node",
  },
  external: [
    "node:sqlite",
    "sqlite-vec",
    "@huggingface/transformers",
    "onnxruntime-node",
    "onnxruntime-common",
    "onnxruntime-web",
    "sharp",
  ],
});
