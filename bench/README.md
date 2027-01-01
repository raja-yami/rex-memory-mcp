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

## Bounded 2-Hop Traversal (`REX_ENABLE_2HOP`, Task 2.8) & 10,000-Memory Load Test

Evaluated on `corpusVersion: 3` (78 queries) comparing default `2-hop OFF` (`bench/baseline.json`) against opt-in `REX_ENABLE_2HOP=1` (`WITH RECURSIVE`, max depth 2, entity-anchored seeds `<= 8`, hub suppression `degree <= 6`, fan-out `<= 20`, score bonus `+0.06 < 0.08`, active memories only):

| Mode | Split | N | OFF `R@3` | ON `R@3` | OFF `R@5` | ON `R@5` | OFF `MRR` | ON `MRR` | OFF `AvgTok` | ON `AvgTok` | OFF `AvgMs`/`P95Ms` | ON `AvgMs`/`P95Ms` | `Forb@5` |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `bm25-only` | `overall` | 78 | 0.8654 | **0.8910** | 0.8974 | **0.9103** | 0.8565 | **0.8643** | 1167.1 | 1167.0 | 28.39 / 37.98 | 22.78 / 29.53 | 0 / 0 |
| `bm25-only` | `tune` | 39 | 0.8590 | **0.8846** | 0.8974 | **0.9231** | 0.8648 | **0.8697** | 1173.0 | 1171.3 | 29.50 / 39.45 | 23.23 / 31.54 | 0 / 0 |
| `bm25-only` | `test` | 39 | 0.8718 | **0.8974** | 0.8974 | 0.8974 | 0.8483 | **0.8590** | 1161.3 | 1162.7 | 27.27 / 36.81 | 22.33 / 28.55 | 0 / 0 |
| `bm25-only` | `hard:test` | 14 | 0.6429 | **0.7143** | 0.7143 | 0.7143 | 0.5774 | **0.6071** | 1158.6 | 1159.6 | 29.38 / 36.81 | 24.31 / 29.53 | 0 / 0 |
| `bm25-only` | `two_hop` (all / tune / test) | 12 (6/6) | 0.3333 | **0.5000** | 0.4167 | **0.5000** | 0.2133 (0.2460 / 0.1806) | **0.2639** (**0.2778** / **0.2500**) | 1168.0 | 1168.2 | 28.81 / 35.55 | 23.31 / 27.16 | 0 / 0 |
| `hybrid` | `overall` | 78 | 0.8846 | 0.8846 | 0.8974 | 0.8974 | 0.8658 | **0.8665** | 1168.4 | 1169.0 | 53.49 / 64.97 | 53.54 / 65.75 | 0 / 0 |
| `hybrid` | `tune` | 39 | 0.8718 | 0.8718 | 0.8974 | 0.8974 | 0.8598 | **0.8611** | 1168.3 | 1169.0 | 54.16 / 64.97 | 54.49 / 65.75 | 0 / 0 |
| `hybrid` | `test` | 39 | 0.8974 | 0.8974 | 0.8974 | 0.8974 | 0.8718 | 0.8718 | 1168.4 | 1168.9 | 52.81 / 66.01 | 52.60 / 68.82 | 0 / 0 |
| `hybrid` | `hard:test` | 14 | 0.7143 | 0.7143 | 0.7143 | 0.7143 | 0.6429 | 0.6429 | 1167.5 | 1167.6 | 55.75 / 66.22 | 57.90 / 71.01 | 0 / 0 |
| `hybrid` | `two_hop` (all / tune / test) | 12 (6/6) | 0.4167 | 0.4167 | 0.5000 | 0.5000 | 0.2944 (0.2556 / 0.3333) | **0.2986** (**0.2639** / 0.3333) | 1172.3 | 1172.3 | 54.20 / 68.24 | 57.80 / 71.01 | 0 / 0 |

### Synthetic 10,000-Memory Load Test (Tasks 2.7 & 2.8)

Measured in an isolated temporary directory (`10,000` stored memories: `8,500` active + `1,500` superseded via `SUPERSEDES` edges, `54.60 MB` SQLite + FTS5 + 384-dim `sqlite-vec` DB, `850` unique file paths with `400` existing and `450` missing, plus degree-2,000 hub symbols):

| Operation | Config | Runs | `avgMs` | `p50Ms` | `p95Ms` | `AvgTok` | Process RSS | V8 Heap Used | Notes |
|---|---|---:|---:|---:|---:|---:|---:|---:|---|
| `memory_retrieve` (`bm25-only`) | `2-hop OFF` | 100 | 129.06 ms | 125.41 ms | 156.66 ms | 1172.7 | 128.90 MB | 23.09 MB | Uncached distinct queries |
| `memory_retrieve` (`bm25-only`) | `2-hop ON` | 100 | 150.85 ms | 144.62 ms | 186.61 ms | 1172.9 | 137.56 MB | 30.10 MB | `+21.8 ms` avg with degree-2,000 hubs suppressed |
| `memory_retrieve` (`sqlite-vec` 384d) | `2-hop OFF` | 100 | 191.29 ms | 190.06 ms | 218.47 ms | 1172.9 | 172.38 MB | 24.98 MB | Exact/vec0 384-dim KNN + BM25 + 1-hop |
| `memory_retrieve` (`sqlite-vec` 384d) | `2-hop ON` | 100 | 204.85 ms | 197.20 ms | 236.86 ms | 1172.8 | 171.36 MB | 29.57 MB | `+13.6 ms` avg, zero token bloat |
| `memory_status({ check_links: true })` | 500-stat cap | 30 | 171.29 ms | 168.12 ms | 214.15 ms | – | 171.70 MB | 18.69 MB | `checked: 500, missing: 250, truncated: true, uncheckedCount: 350` |
| `rex-memory-mcp --report` | default (no links, no integrity) | 5 | 57.29 ms | – | 64.58 ms | – | 95.5 MB | 28.4 MB | `integrityCheck: "skipped"` (opt-in `--check-integrity`) |
| `rex-memory-mcp --report --check-links` | 500-path cap, no integrity | 5 | 100.33 ms | – | 108.17 ms | – | 111.8 MB | 20.8 MB | `integrityCheck: "skipped"`; `checked: 500, missing: 440, truncated: true, uncheckedCount: 100` |
| `rex-memory-mcp --report --check-integrity` | no links | 5 | 81,683.09 ms (~81.7 s) | – | 85,771.97 ms (~85.8 s) | – | 62.9 MB | 24.4 MB | `integrity.ok: true` (bottleneck: O(N²) `checkIntegrity()` FTS `NOT EXISTS` join on unindexed `memory_id`) |
| `rex-memory-mcp --report --check-links --check-integrity` | 500-path cap | 5 | 74,358.23 ms (~74.4 s) | – | 83,754.38 ms (~83.8 s) | – | 69.5 MB | 28.5 MB | `checked: 500, missing: 440, truncated: true, uncheckedCount: 100` (same `checkIntegrity()` FTS bottleneck) |
| `--report --check-integrity` (hardening) | no links | 5 | 984.27 ms | 990.25 ms | 1,036.38 ms | – | – | – | All five integrity checks passed |
| `--report --check-links --check-integrity` (hardening) | 500-path cap | 5 | 835.70 ms | 825.48 ms | 1,033.67 ms | – | – | – | All five passed, 500 paths checked |

Hardening rerun (2027-01-01, Windows, Node 26.14.0): elapsed wall time per fresh CLI process including startup, JSON output, nearest-rank percentiles. Stored 500 batches of 20 via MCP in BM25-only mode with 8,500 cyclic topic keys, 850 paths (400 present) and five hub symbols. Verified 8,500 active, 1,500 superseded and 10,000 FTS rows. The original vector-backed fixture and timing environment differ, so the historical 81.68 s and 74.36 s are reference values. The links group ran second and may benefit from OS caching. The new reconciliation trades memory for speed by keeping IDs and content in a map during the scan.

`REX_ENABLE_2HOP` is retained as **opt-in, off by default** (`bench/baseline.json` continues to guard default `REX_ENABLE_2HOP=false`).

## Task 3.7 Hygiene & Case-Collision Evaluation (Schema v4)

Post-`3.7` `code-extractor.ts` noise filtering evaluated on `corpusVersion: 3` (pre-`3.7` `bench/baseline.json` is kept intact for regression checking and `tests/bench-regression.test.mjs`):

| Metric (99 active memories) | Pre-3.7 Baseline | Post-3.7 | Change | Target |
|---|---:|---:|---:|---:|
| `autoExtractedSymbolsPerMemory` | `0.2020` (`20`) | `0.1010` (`10`) | **`-50.0%`** | `>= 40%` drop |
| `knownNoiseSymbolsPerMemory` | `0.0808` (`8`) | `0.0000` (`0`) | **`-100.0%`** | `>= 40%` drop |
| `bm25-only` `test` `recall@5` / `MRR` | `0.8974` / `0.8483` | `0.8974` / `0.8462` | `0.0%` / `-0.25%` | no regression |
| `hybrid` `test` `recall@5` / `MRR` | `0.8974` / `0.8718` | `0.8974` / `0.8718` | `0.0%` / `0.0%` | no regression |
| `case_collision` (`q75`–`q78`, `bm25-only` & `hybrid`) | `R@1 = 1.0000` | `R@1 = 1.0000` | `0.0%` | evaluate before locking v4 |

**Normalization Decision (ADR 0004 #7):** SQLite schema v4 keeps `entities.normalized_name` lowercased (preserving deterministic entity hashes and cross-OS/case-insensitive recall) while keeping original file/symbol casing in `memories.file_paths_json` and `symbols_json` (used by `check_links`). Intra-memory case collisions are deduplicated preferring `explicit > extracted > heuristic`. Ecosystem proper nouns (`GraphQL`, `SQLite`, `OpenAI`, etc.) and generic prose compounds are filtered only from unbackticked heuristic extraction; backticked code references remain `extracted` (excluding paths and file extensions).

## Adding New Cases

1. Add any live file path to `workspaceFiles` (omit deleted paths for stale-link cases).
2. Append a memory entry to `memories` with a unique `key`, `tier`, concise English `content` (`<= 180` tokens), and optional `topic_key`, `file_paths`, `symbols`, `tags`, `source_authority`, `session_id`, or `supersedesKeys`.
3. Optionally add a `conflictResolutions` entry (`keep_winner` or `merge` with `resultKey`).
4. Append a query to `queries` with a unique `id`, `split` (`"tune"` or `"test"`), `category`, optional `difficulty` (`"standard"` or `"hard"`) and `hardPattern` (`"paraphrase"`, `"distractor"`, `"two_hop"`, or `"case_collision"` when `difficulty` is `"hard"`), `request`, `expectedKeys`, and optional `forbiddenKeys`.
5. Run `npm run bench -- --mode bm25-only` and `npm test` to validate corpus integrity.

## Cached ONNX profiles (2027-01-01)

Windows x64, Node 26.14.0, Transformers.js 4.3.2. Run node bench/profile.mjs once
per REX_EMBEDDING_PROFILE in a fresh process after --warmup. Cache only.
RSS measured before dynamic runtime import and after 20 alternating short
document/query inferences. One run, no DB or MCP traffic. MB is decimal.

| q8 profile | Cache MB | RSS start / end MiB | Added MiB | Load + first ms | Mean next 20 ms |
|---|---:|---:|---:|---:|---:|
| default | 23.7 | 78.8 / 167.2 | 88.4 | 584 | 4.48 |
| multilingual-e5-small | 135.4 | 80.6 / 473.6 | 393.0 | 1434 | 5.29 |

E5 cold download plus warmup took 35.6 s. MiniLM was already cached.
E5 exceeds the default low-memory footprint. Allow additional headroom for
long inputs, concurrent processes and SQLite. These figures are not caps.

## Indonesian and English evaluation

Run node bench/mixed.mjs after npm run build with both q8 models cached under
REX_MEMORY_DIR/models. Set REX_OFFLINE_ONLY=1 for a cache-only run. Use
--details for per-query results or --record to refresh only baseline.json's
mixed section after all three runs succeed. The English v3 suite stays separate.
Mixed v1 has 18 semantic memories, six tune queries and 12 test queries with
disjoint targets. Each split has equal counts of Indonesian, English and
code-switched queries. Some targets are written in the other language.

| Mode | Test Recall@5 | Test MRR |
|---|---:|---:|
| BM25 | 7/12 | 0.5833 |
| MiniLM hybrid | 10/12 | 0.7375 |
| E5 hybrid | 11/12 | 0.8176 |

These are small descriptive samples, not a new CI threshold. A single hit
changes test recall by 8.3 percentage points. Ranking ties can vary.
