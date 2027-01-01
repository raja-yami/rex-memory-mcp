import fs from "node:fs";
import { registerSourceModules } from "../tests/helpers.mjs";
import { runModeBenchmark } from "./run.mjs";
import { validateCorpus } from "./lib.mjs";
registerSourceModules();
const { resolveProfile } = await import("../src/embeddings/profiles.ts");
const corpus = JSON.parse(fs.readFileSync("bench/mixed.json", "utf8"));
const errors = validateCorpus(corpus);
if (errors.length) throw Error(errors.join("\n"));
const profiles = {};
for (const key of ["bm25-only", "default", "multilingual-e5-small"]) {
  const lexical = key === "bm25-only";
  const result = await runModeBenchmark(lexical ? "bm25-only" : "hybrid", corpus, {
    profile: resolveProfile(lexical ? "default" : key),
  });
  const { status, modelId, dimensions, splits, recordedAt } = result;
  profiles[key] = { status, modelId, dimensions, splits, recordedAt };
  process.stdout.write(JSON.stringify({ key, splits }) + "\n");
  if (process.argv.includes("--details")) process.stdout.write(JSON.stringify(result.queries) + "\n");
}
if (process.argv.includes("--record")) {
  const file = "bench/baseline.json";
  const baseline = JSON.parse(fs.readFileSync(file, "utf8"));
  baseline.mixed = { corpusVersion: corpus.corpusVersion, profiles };
  fs.writeFileSync(file, JSON.stringify(baseline, null, 2) + "\n");
}
