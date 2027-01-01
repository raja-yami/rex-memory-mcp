# Changelog

All notable changes to this project are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Entries for released versions come from the git history and the README upgrade notes.

## [Unreleased]

## [0.5.0] - 2027-01-01

### Added

- Resolve embedding profiles via `REX_EMBEDDING_PROFILE`. The `default` profile uses `Xenova/all-MiniLM-L6-v2` (384 dimensions). The opt-in `multilingual-e5-small` profile uses a quantized q8 model (384 dimensions) with `query:` and `passage:` prefixes, as documented in ADR 0005.
- Add strict offline model loading via `REX_OFFLINE_ONLY` (default `false`). It sets `allowRemoteModels = false` and makes zero remote model fetch attempts when the local cache is empty.
- Add an Indonesian–English mixed benchmark corpus (`bench/mixed.mjs` and `bench/baseline.json`) and tests that characterize FTS5 behavior for Indonesian affixes and technical tokens (`tests/fts-indonesian.test.mjs`).

### Changed

- Report keyword-only (BM25) fallback in `memory_status` and in `memory_retrieve` notices within `max_tokens`. For an offline cache miss, run `--warmup` while online or provision a local model cache. For an embedding mismatch, rebuild the active repository's index with `rex-memory-mcp --reindex --project "PROJECT_ROOT"`, substituting its absolute path.
- Tie MCP language guidance to the active search mode. `bm25-only` keeps technical English guidance even when a multilingual profile is configured. E5 in ONNX mode supports Indonesian, English, and mixed text.
- Reject unknown embedding profiles, reserved `#profile=` model IDs, and invalid explicit dimensions at startup.
- Record Phase 4 G6 closure and Prelint follow-up decisions in `Plan-Development-Rex.md`.
- Keep SQLite at schema v4, FTS5 on `unicode61`, and credential screening (`REX_BLOCK_SECRETS`) off by default.

### Verified

- Typecheck and build passed. All 143 tests passed.
- The BM25-only benchmark regression check passed.
- VerdictGate strict full check passed with verified evidence and complete coverage.

## [0.4.1] - 2027-01-01

### Fixed

- Mark `memory_retrieve` with `idempotentHint: false` to reflect uncached `access_count` writes, and amend ADR 0002 (`docs/decisions/0002-readonly-inspection-path.md`) to match.
- Preserve distinct explicit path spellings within one memory for case-sensitive link checks while sharing normalized graph entities.

### Changed

- Reconcile SQLite and FTS5 rows in linear passes during integrity checks on schema v4.
- Unify the `memory_store` input schema across guard modes so optional `topic` and `reasoning` fields are accepted consistently, screened when `REX_BLOCK_SECRETS` is enabled, and discarded before persistence.

### Added

- Opt in with `REX_BLOCK_SECRETS=1` or `true` (off by default, best-effort pattern filter) to reject likely credentials atomically before store, merge, or JSONL `--import` writes, reporting redacted `SECRET_DETECTED` errors with batch entry indices (`entries[i].<field>`), 1-based import line numbers (`line N`), or merge field names.

## [0.4.0] - 2027-01-01

### Phase 3A — Export, import, and storage integrity

- Read-only `--export` produces deterministic JSONL or Markdown for memories, entity links, memory edges, audit logs, and metadata. Markdown includes a privacy warning.
- `--import` validates JSONL before writing and merges idempotently by memory ID and active content hash. Replace mode requires `--mode replace --confirm` and saves a pre-replace backup at `backups/memory.pre-replace.<ts>.bak.db`. Cross-repository imports require `--from-repo <old_id>` or `--allow-repo-remap`.
- `--map-repos` lists existing databases and proposes repository ID matches. Merging requires `--confirm`. Deleting a source database also requires `--delete-source`.
- Schema migrations take a consistent `VACUUM INTO` backup before changing the database and abort if the backup fails. `REX_MAX_BACKUPS` controls retention and defaults to five.
- The read-only `memory_status` option `check_integrity` checks SQLite integrity, foreign keys, FTS row and content consistency, and orphaned links. It is off by default.

### Phase 3B — Diagnostic report and link provenance

- The read-only `--report` CLI writes deterministic Markdown or JSON to stdout only. Both formats warn that previews contain unredacted memory text. Link and integrity scans are opt-in via `--check-links` and `--check-integrity`. Capped link scans report how many paths remain unchecked.
- `code-extractor.ts` filters ecosystem names, prose compounds, and web hostnames from heuristic extraction. Backticked symbols retain `extracted` provenance, and case collisions prefer `explicit` over `extracted` over `heuristic`.
- SQLite schema v4 stores link provenance (`explicit`, `extracted`, `heuristic`, or `unknown`). Export and import preserve it. Existing links and legacy JSONL records without provenance default to `unknown`.

### Upgrade and performance notes

- A v3 database migrates to v4 automatically on the first write, after creating `backups/memory.v3-to-v4.<ts>.bak.db` inside the repository's database directory.
- `checkIntegrity()` can take quadratic time ($O(N^2)$), so a scan can be expensive at 10,000 memories. Routine status and report calls skip it by default.

## [0.3.0] - 2026-12-31

### Added

- Opt-in `REX_ENABLE_2HOP` (`1` or `true`, default `false`, ADR 0004 #8) bounded 2-hop `WITH RECURSIVE` retrieval graph expansion across shared non-hub entities (`degree <= 6`) and `SUPERSEDES`/`CONFLICTS_WITH` memory edges (`+0.06` score bonus `< 0.08`, active memories only). Improves `bm25-only` `test` `R@3` (`0.8718 -> 0.8974`) and `MRR` (`0.8483 -> 0.8590`; `two_hop:test` `MRR` `0.1806 -> 0.2500`) and `hybrid` overall `MRR` (`0.8658 -> 0.8665`) with zero regressions (`Forb@5 = 0`) and bounded latency at 10,000 memories.
- Opt-in `check_links` parameter on `memory_status` (default `false`, ADR 0004 #4/#6/#7) for read-only stale file-link detection. Reads original-case `file_paths_json` from active, non-expired memories, deduplicates unique paths, walks segments under `canonicalRoot` via `fs.lstatSync` (caching intermediate ancestor directories) without following symlinks or directory junctions, caps checks at 500 unique paths per call (and total `fs.lstatSync` calls at `4x` the unique-path limit, up to 2,000 calls by default), marks partial scans with `truncated: true` and `uncheckedCount`, and leaves output byte-for-byte unchanged when `check_links` is omitted or `false`.
- Optional `tokensIfAll` field on `memory_retrieve` responses when `omittedCount > 0`, reporting the estimated `max_tokens` budget needed to return all candidate memories untrimmed. Reserved inside the `max_tokens` envelope following ADR 0001 and absent when `omittedCount === 0` so untruncated responses stay byte-for-byte unchanged.
- Phase 2A retrieval benchmark harness in `bench/` (`npm run bench`, `bench/corpus.json` at `corpusVersion: 3` with 78 queries split into 39 `tune` / 39 `test`, `standard` + `hard` subsets including `paraphrase`, `distractor`, `two_hop`, and `case_collision`, latency metrics `avgMs`/`p95Ms`, and symbol-noise metrics), recorded baselines in `bench/baseline.json` for `bm25-only` and `hybrid`, CI regression gates (failing when `test` `recall@5` or `MRR` drops by `> 5%` or `>= 2` queries), and regression tests (`tests/bench-regression.test.mjs`, `tests/tokens-if-all.test.mjs`, `tests/check-links.test.mjs`, `tests/two-hop-retrieval.test.mjs`).
- ADR 0004 (`docs/decisions/0004-memory-graph-boundary.md`) documenting the accepted Memory Graph vs Code Graph boundary.

### Changed

- Rebalanced Stage 2 retrieval weights in `src/pipeline/stage6-retrieve.ts` after a 40-config grid search on `bench/` (`corpusVersion: 3`, selected strictly on `tune` and validated on held-out `test`): RRF relevance weight `0.62 -> 0.85`, validity/authority weight `0.23 -> 0.12`, static `procedural`/`semantic` tier boosts `0.12/0.08/0.08 -> 0.02/0.02/0.02`, and topic-diversity penalty `0.15 -> 0.05`. Improves `bm25-only` `test` `R@5` `0.8718 -> 0.8974` and `MRR` `0.7885 -> 0.8483` (`hard:test` `R@5` `0.6429 -> 0.7143`), and improves `hybrid` `test` `MRR` `0.8590 -> 0.8718` with zero regressions and `forbiddenHitsAt5 = 0`.
- Documented token estimator calibration against the offline `Xenova/all-MiniLM-L6-v2` WordPiece tokenizer and synthetic 10,000-memory load test results in `bench/README.md`.
- Updated `docs/TRUST-MODEL.md` and `README.md` with `check_links`, `tokensIfAll`, and `REX_ENABLE_2HOP` documentation.

### Notes

- Post-v0.2.0 maintenance commits included prior to Phase 2A: `435f72f` (non-blocking ONNX store test) and `e89f2fc` (agent rule note for `REX_MAX_AUTHORITY`).
- Database schema version remains `3` (no migration required when upgrading from `0.2.0`). All new options (`check_links`, `REX_ENABLE_2HOP`) are off by default.

## [0.2.0] - 2026-12-30

### Added

- `rex_meta` table recording the embedding model, dimension, and embedding schema version of each database. `memory_status` now reports the stored index in `embeddingEngine.indexStatus` (`ok`, `mismatch_dims`, `mismatch_model`), `indexDimensions`, and `indexModel`. `dimensions` and `modelId` still show the configuration.
- `rex-memory-mcp --reindex [--project <path>]` rebuilds the vector index of one repository with the configured model. It is command-line only, refuses `bm25-only` mode, and swaps the index in one transaction.
- `notice` field in `memory_retrieve` and `memory_status` results, present only when the vector index does not match the configured model or dimensions. It names the cause and the `--reindex` command. With an `ok` index the output is unchanged. In `memory_retrieve` the notice is counted in `max_tokens`. ADR in `docs/decisions/0001-index-mismatch-notice.md`.
- Read-only open mode for the SQLite adapter, used by `memory_status` and by `memory_prune` with `dry_run: true`. It never creates a directory or file, never migrates, never changes the journal mode, and does not load `sqlite-vec` (`sqliteVecEnabled` reports whether the extension file is available). When no `-wal` or `-shm` file exists it opens the database `immutable`, so it creates no side file either. ADR in `docs/decisions/0002-readonly-inspection-path.md`.
- `memory_status` returns `status: "not_initialized"` for a repository without a database, and `schemaVersion` with `migrationPending: true` for a database that is still at schema version 2. `memory_prune` with `dry_run: true` returns `status: "not_initialized"` with zero counts when there is no database.
- Tool annotations are pinned by `tests/tool-annotations.test.mjs`. `memory_retrieve` changes from `readOnlyHint: true` to `false`, because it increments `access_count` and may create or migrate the database on first use. Clients that ask before running tools that are not read-only may now prompt on every retrieve call. The other annotation values do not change. The descriptions of `memory_prune` (what `dry_run: true` and `dry_run: false` do) and `memory_status` (read-only, `not_initialized`, `migrationPending`) now say so, and README and `docs/TRUST-MODEL.md` explain the read-only path and the annotations.
- `REX_ALLOWED_ROOTS` (off by default): a list of absolute roots, separated by `;` on Windows and `:` elsewhere. When set, a call whose project is not the same as or inside one of them fails with `PROJECT_PATH_NOT_ALLOWED` before anything is read or written. It applies to `project_path`, the MCP workspace root, the working directory and `--reindex --project`, resolves `..` and symlinks (also below paths that do not exist yet), and compares case-insensitively on Windows only. The error repeats the path the client sent, and when the Git root of that path is what fails it also names that root. It never lists the allowed roots. A relative entry stops the server at start. Tool errors from these two options carry a `code` field next to `error` and `tool`.
- `REX_MAX_AUTHORITY` (off by default): `user_explicit`, `verified_code`, or `agent_inferred`. A `memory_store` batch with any `source_authority` above it is rejected whole with `AUTHORITY_EXCEEDS_LIMIT` before any write. An invalid value stops the server at start. ADR in `docs/decisions/0003-reject-excess-authority.md`. Neither option makes Rex safe for clients that do not trust each other (see `docs/TRUST-MODEL.md`). A `memory_resolve_conflict` merge entry is stored as `user_explicit` but never above `REX_MAX_AUTHORITY` (with the option unset it stays `user_explicit`). A merge of memories stored above the limit (for example before the limit was set) is rejected with `AUTHORITY_EXCEEDS_LIMIT` and changes nothing, instead of replacing them with a weaker entry. `keep_winner` and `invalidate_all` are not affected.
- Tests for index mismatch, reindex, and migration from v0.1.1 databases, with SQL-dump fixtures in `tests/fixtures/` and the script that regenerates them.
- `docs/TRUST-MODEL.md`: trust assumptions for `project_path`, `source_authority`, and per-repository isolation.
- `.verdictgate.json` with `typecheck`, `build`, and `test` gates.

### Changed

- `memory_status` and `memory_prune` with `dry_run: true` no longer create a database, no longer run the schema migration, and no longer archive duplicate rows when opening a legacy database. Before, the first `memory_status` call on a new or 0.1.x repository did all of that. The first store, retrieve, resolve or real prune still does. `memory_status` also no longer touches the query cache bookkeeping, and it does not use a pooled connection.
- Database schema version is now 3. Opening a 0.1.x database migrates it in one transaction and only adds `rex_meta`. The migration records `Xenova/all-MiniLM-L6-v2` and the dimension of the existing vector table.
- If the configured model or dimension differs from the stored index, Rex logs one warning per database, answers with BM25 and graph search only, and stores new memories as `pending` without writing vectors. Before, a changed `REX_EMBEDDING_DIMS` made `memory_status` report the new value while the index kept the old one.
- `tests/embedding-dimension.test.mjs` runs in `npm test`. It reproduces the changed-dimension bug and checks `indexDimensions` and `indexStatus`.
- Existing tests that used `memory_status` to create or migrate a database now call `memory_prune` or `memory_retrieve` for that (`tests/helpers.mjs`, `bm25-tokenization`, `e2e-contract`, `embedding-dimension`, `embedding-meta`, `embedding-status`, `storage-integrity`). The failed-migration test uses `memory_prune` so the migration is still attempted.
- Three existing assertions on `user_version` changed from 2 to 3 (`tests/storage-integrity.test.mjs`, `tests/bm25-tokenization.test.mjs`).

### Upgrade notes

- If you used a model other than the default on a 0.1.x database, run `--reindex` once so the recorded model is correct.

## [0.1.1] - 2026-12-28

Commit `95beaa1`: "fix: harden transactional integrity, multi-window cache, lifecycle, and token budgeting".

### Changed

- Hardening of transactional integrity, the multi-window cache, server lifecycle, and token budgeting (changes touch `src/pipeline`, `src/storage`, `src/core/token-budget.ts`, and `src/embeddings/onnx-provider.ts`).
- Repository identity: remote paths keep case and non-default ports. Shared clones and linked worktrees use the origin name instead of the local folder name. On macOS and Linux, local paths keep case.
- The test suite grew from the initial release (`tests/pipeline.test.mjs`).

### Upgrade notes

- The identity changes above can select a different `repo_id` for an existing project. Run `memory_status` before storing new memories. Existing database directories are not moved or merged automatically.

## [0.1.0] - 2026-12-28

Commit `9e0f5c6`: "feat: initial release of Rex Memory MCP v0.1.0".

### Added

- Local-first MCP server over stdio with per-repository SQLite databases.
- Tools: `memory_store`, `memory_retrieve`, `memory_resolve_conflict`, `memory_prune`, `memory_status`.
- Resources: `memory://current/overview`, `memory://current/conflicts`.
- Hybrid retrieval with BM25 (FTS5) and vectors (`sqlite-vec`), with a lazy ONNX embedding model and a BM25-only fallback.
- Conflict resolution by content hash, `topic_key`, and `source_authority`.

[0.5.0]: https://github.com/raja-yami/rex-memory-mcp/compare/v0.4.1...v0.5.0
[0.4.1]: https://github.com/raja-yami/rex-memory-mcp/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/raja-yami/rex-memory-mcp/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/raja-yami/rex-memory-mcp/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/raja-yami/rex-memory-mcp/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/raja-yami/rex-memory-mcp/compare/9e0f5c6...v0.1.1
[0.1.0]: https://github.com/raja-yami/rex-memory-mcp/commit/9e0f5c6
