# Rex Memory MCP Retrieval Benchmark (`bench/`)

End-to-end retrieval evaluation harness for Rex Memory MCP. It drives the compiled server (`dist/index.js`) over stdio against an isolated temporary workspace and SQLite directory—never touching user databases.

## Files

- `corpus.json`: Evaluation corpus (memories across all 4 tiers, conflict resolutions, simulated workspace files, and 50 labeled queries split strictly into `tune` and `test`).
- `lib.mjs`: Pure corpus validation, metric aggregation, formatting, and regression threshold logic.
- `run.mjs`: CLI benchmark runner (`npm run bench`).
- `baseline.json`: Recorded baseline metrics for `bm25-only` (and `hybrid` once verified).

## Splits & Categories

Queries are strictly divided into two disjoint splits:
- `tune` (25 queries): used during Phase 2B weight tuning, 2-hop experiments, and calibration.
- `test` (25 queries): held-out set enforced by the CI regression gate. Do **not** tune weights directly against `test`.

Each split contains 5 queries from each category:
1. `general`: architecture decisions, conventions, bug root-causes, and active working plans.
2. `file_symbol`: queries carrying `active_files`, symbols, or error codes (`ERR_*`, `SQLITE_*`, `ECONNRESET`, `TS*`).
3. `entity_noise`: queries containing common ecosystem terms (`LangChain`, `DevOps`, `WebSocket`, `OpenAI`, `CircleCI`, `GraphQL`, `HuggingFace`, etc.) embedded in prose without explicit `symbols`, measuring extractor noise before Phase 3 (`3.7`).
4. `stale_link`: memories pointing to deleted/moved paths omitted from `workspaceFiles`, providing a foundation for Phase 2B (`2.7`) `check_links`.
5. `conflict_supersede`: topic-key superseding, explicit `supersedes_ids`, authority-guarded conflicts (`keep_winner`), and `merge` resolutions. Superseded/archived keys are listed in `forbiddenKeys` and must not appear in top-5 active results.

## Metrics

- `recall@1`, `recall@3`, `recall@5`: fraction of `expectedKeys` retrieved in the top `k` items, averaged across queries.
- `MRR`: Mean Reciprocal Rank of the first relevant item returned.
- `avgTokensUsed`, `p95TokensUsed`: mean and 95th-percentile estimated JSON response size (`tokensUsed`).
- `forbiddenHitsAt5`: count of queries where any superseded/invalidated key appeared in top-5 active results.
- Corpus symbol entity stats (read directly from the benchmark SQLite DB in read-only mode):
  - `symbolEntitiesPerMemory`: active `(memory_id, entity_id)` symbol links ÷ active memories.
  - `autoExtractedSymbolsPerMemory`: stored symbols not passed explicitly ÷ active memories.
  - `knownNoiseSymbolsPerMemory`: active symbol links matching `knownNoiseTerms` ÷ active memories.

## Usage

Build first (`npm run build`), then run:

```bash
# Deterministic BM25-only benchmark (table output)
npm run bench

# JSON output to stdout or file
npm run bench -- --mode bm25-only --json
npm run bench -- --mode bm25-only --out bench-report.json

# Hybrid ONNX benchmark (uses cached model or downloads it into a temp dir)
npm run bench -- --mode hybrid

# Regression check against bench/baseline.json (non-zero exit on regression)
npm run bench -- --mode bm25-only --check

# Update bench/baseline.json with verified run output
npm run bench -- --mode bm25-only --update-baseline bench/baseline.json
```

### Regression Gate Rule

A `--check` run fails (exit code `1`) when **`recall@5`** or **`MRR`** on the **`test`** split drops by **more than 5%** relative to baseline **OR** by **at least 2 queries** (query-equivalents). Drops confined to `tune` do not fail the gate.

## Adding New Cases

1. Add any live file path to `workspaceFiles` (omit deleted paths for stale-link cases).
2. Append a memory entry to `memories` with a unique `key`, `tier`, concise English `content` (`<= 180` tokens), and optional `topic_key`, `file_paths`, `symbols`, `tags`, `source_authority`, `session_id`, or `supersedesKeys`.
3. Optionally add a `conflictResolutions` entry (`keep_winner` or `merge` with `resultKey`).
4. Append a query to `queries` with a unique `id`, `split` (`"tune"` or `"test"`), `category`, `request`, `expectedKeys`, and optional `forbiddenKeys`.
5. Run `npm run bench -- --mode bm25-only` and `npm test` to validate corpus integrity.
