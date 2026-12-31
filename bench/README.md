# Rex Memory MCP Retrieval Benchmark (`bench/`)

End-to-end retrieval evaluation harness for Rex Memory MCP. It drives the compiled server (`dist/index.js`) over stdio against an isolated temporary workspace and SQLite directory—never touching user databases.

## Files

- `corpus.json`: Evaluation corpus (`corpusVersion: 3`; memories across all 4 tiers, conflict resolutions, simulated workspace files, and 78 labeled queries split strictly into `tune` and `test`: 50 `standard` + 28 `hard`).
- `lib.mjs`: Pure corpus validation, metric aggregation, formatting, and regression threshold logic.
- `run.mjs`: CLI benchmark runner (`npm run bench`).
- `baseline.json`: Recorded baseline metrics for `bm25-only` (and `hybrid` once verified).

## Splits & Categories

Queries are strictly divided into two disjoint splits:
- `tune` (39 queries: 25 `standard` + 14 `hard`): used during Phase 2B weight tuning, 2-hop experiments, and calibration.
- `test` (39 queries: 25 `standard` + 14 `hard`): held-out set enforced by the CI regression gate. Do **not** tune weights directly against `test`.

Each split contains 5 `standard` queries from each category:
1. `general`: architecture decisions, conventions, bug root-causes, and active working plans.
2. `file_symbol`: queries carrying `active_files`, symbols, or error codes (`ERR_*`, `SQLITE_*`, `ECONNRESET`, `TS*`).
3. `entity_noise`: queries containing common ecosystem terms (`LangChain`, `DevOps`, `WebSocket`, `OpenAI`, `CircleCI`, `GraphQL`, `HuggingFace`, etc.) embedded in prose without explicit `symbols`, measuring extractor noise before Phase 3 (`3.7`).
4. `stale_link`: memories pointing to deleted/moved paths omitted from `workspaceFiles`, providing a foundation for Phase 2B (`2.7`) `check_links`.
5. `conflict_supersede`: topic-key superseding, explicit `supersedes_ids`, authority-guarded conflicts (`keep_winner`), and `merge` resolutions. Superseded/archived keys are listed in `forbiddenKeys` and must not appear in top-5 active results.

### Difficulty Subset (`standard` vs `hard`)

Each query carries an optional `difficulty` field (defaults to `"standard"`). The 28 `hard` queries (14 `tune`, 14 `test`) prevent ceiling saturation and include a `hardPattern` tag:
1. `paraphrase` (3 `tune` / 3 `test`): low lexical overlap describing symptoms rather than target mechanism terms.
2. `distractor` (3 `tune` / 3 `test`): dense clusters of active memories sharing files/symbols with subtle distinguishing details.
3. `two_hop` (6 `tune` / 6 `test`): queries naming a trigger entity or retired/conflicting memory while the target is linked via an intermediate symbol, `SUPERSEDES` edge, or active `CONFLICTS_WITH` edge.
4. `case_collision` (2 `tune` / 2 `test`): pairs of memories targeting paths/symbols that differ only by letter casing (`README.md` vs `Readme.md`, `Config.ts` vs `config.ts`, `Router.ts` vs `router.ts`, `Metrics.ts` vs `metrics.ts`) to inform entity-lowercasing evaluation (ADR 0004 Decision #7, Task `3.7`).

## Metrics

- `recall@1`, `recall@3`, `recall@5`: fraction of `expectedKeys` retrieved in the top `k` items, averaged across queries.
- `MRR`: Mean Reciprocal Rank of the first relevant item returned.
- `avgTokensUsed`, `p95TokensUsed`: mean and 95th-percentile estimated JSON response size (`tokensUsed`).
- `avgMs`, `p95Ms`: mean and 95th-percentile end-to-end `memory_retrieve` latency in milliseconds (`performance.now()`). Reported for diagnostics and Phase 2B (`2.8`) gating; **not** enforced by `--check` to avoid flaky failures from CPU jitter.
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

A `--check` run fails (exit code `1`) when **`recall@5`** or **`MRR`** on the full held-out **`test`** split (`N = 39`, combining `standard` and `hard`) drops by **more than 5%** relative to baseline **OR** by **at least 2 queries** (query-equivalents). Drops confined to `tune` do not fail the gate. Latency (`avgMs`, `p95Ms`) is never gated in `--check`. When `byDifficulty.hard.test` is present, `--check` also prints an informative (non-gating) `hard:test` comparison line.

## Known Limitations & Phase 2B Prerequisites

- Baseline scores (`bm25-only` and `hybrid`) act as an internal **regression guard** on a synthetic, team-authored corpus; they are not a claim of general retrieval quality on real user repositories.
- The `tune` and `test` splits share the same underlying memory corpus, so tuning adjustments made for `tune` can still influence `test` results through overlapping memories.
- `corpusVersion: 3` adds `avgMs`/`p95Ms` latency tracking, expands `two_hop` to 12 queries (6 `tune` / 6 `test`), and adds 4 `case_collision` pairs (2 `tune` / 2 `test`). Note that `hard:test` (`N = 14`) remains informative rather than independently gated.

## Token Estimator Calibration (Task 2.6)

Measured offline against the locally cached `Xenova/all-MiniLM-L6-v2` WordPiece tokenizer (`AutoTokenizer` from `@huggingface/transformers`). An LLM BPE tokenizer (`tiktoken` `cl100k_base` / `o200k_base`) is **not** installed locally due to the zero-WASM dependency policy, so these figures compare the zero-dependency heuristic (`estimateTokens`) to WordPiece plus character/word ratios only:

| Sample Group | N | Avg `symbolRatio` | Avg chars/estTok | Avg estTok/word | Avg `est/MiniLM` | Min–Max `est/MiniLM` | Under MiniLM |
|---|---:|---:|---:|---:|---:|---:|---:|
| `memory_prose` (`corpus v3`) | 110 | 0.022 | 3.62 | 2.08 | 1.264 | 0.871–1.684 | 7 / 110 |
| `file_paths_lists` | 2 | 0.151 | 3.23 | 7.99 | 0.731 | 0.726–0.735 | 2 / 2 |
| `source_code_ts` | 3 | 0.212 | 3.11 | 3.20 | 0.925 | 0.692–1.067 | 1 / 3 |
| `json_retrieve_envelopes` | 2 | 0.199 | 2.85 | 8.20 | 0.860 | 0.860–0.860 | 2 / 2 |

All 110 `corpusVersion: 3` memory contents are well inside MiniLM's 256-token window (`maxMiniLmTokens = 52`). `estimateTokens` is conservative on English prose (`1.264×` WordPiece) and lower than WordPiece on delimiter-heavy JSON/path lists (`0.731×`–`0.860×`), because WordPiece splits every `/`, `.`, `_`, `:`, and quote. The heuristic formula is kept unchanged pending any real BPE calibration requirement.

## Adding New Cases

1. Add any live file path to `workspaceFiles` (omit deleted paths for stale-link cases).
2. Append a memory entry to `memories` with a unique `key`, `tier`, concise English `content` (`<= 180` tokens), and optional `topic_key`, `file_paths`, `symbols`, `tags`, `source_authority`, `session_id`, or `supersedesKeys`.
3. Optionally add a `conflictResolutions` entry (`keep_winner` or `merge` with `resultKey`).
4. Append a query to `queries` with a unique `id`, `split` (`"tune"` or `"test"`), `category`, optional `difficulty` (`"standard"` or `"hard"`) and `hardPattern` (`"paraphrase"`, `"distractor"`, `"two_hop"`, or `"case_collision"` when `difficulty` is `"hard"`), `request`, `expectedKeys`, and optional `forbiddenKeys`.
5. Run `npm run bench -- --mode bm25-only` and `npm test` to validate corpus integrity.
