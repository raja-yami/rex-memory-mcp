# Changelog

All notable changes to this project are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Entries for released versions come from the git history and the README upgrade notes.

## [Unreleased]

### Added

- Link provenance tracking (`explicit`, `extracted`, `heuristic`, `unknown`) on `memory_entities.provenance` with additive SQLite schema migration `v3 -> v4` (`PRAGMA user_version = 4`, `CURRENT_SQLITE_SCHEMA_VERSION = 4`). Existing `v2`/`v3` links default to `'unknown'`, automatic pre-migration `VACUUM INTO` backups (`memory.v3-to-v4.<timestamp>.bak.db`) run before any DDL and abort fail-safe (`PRE_MIGRATION_BACKUP_FAILED`) on failure, and `--export`/`--import` round-trip link provenance (legacy JSONL lines without `provenance` default to `'unknown'`).
- Deterministic, strictly read-only `--report` CLI (`--project <path>`, `--check-links`, `--check-integrity`, `--format markdown|json`, `--mermaid`, ADR 0002 / ADR 0004 #4/#9): prints exclusively to `stdout` (never writes files to disk; no `--out` flag), includes a privacy warning in both Markdown (`> [!WARNING]`) and JSON (`warning`) because previews contain unredacted memory text, and keeps both `--check-links` and `--check-integrity` opt-in (`integrityCheck: "skipped"` when omitted). Prints DB status, schema/migration state, entity and link-provenance counts, hot modules, unresolved conflicts, unread active memories (`access_count = 0`), supersede chains, and optional Mermaid topology without creating or migrating databases (`not_initialized` exits cleanly with code 1). Marks capped `--check-links` scans explicitly as partial (`truncated: true`, `uncheckedCount`). Enforces `REX_ALLOWED_ROOTS`.
- Read-only `--export` CLI (`--format jsonl|markdown`, optional `--project <path>` and `--out <file>`, ADR 0004 #5): exports memories across all tiers and statuses, entity links, `SUPERSEDES`/`CONFLICTS_WITH` edges, audit log, and metadata as deterministic JSONL or as a single compact Markdown document with YAML front matter and an explicit privacy warning (`X-2`), enforcing `REX_ALLOWED_ROOTS` without creating or migrating databases.
- Validated, idempotent `--import <file>` CLI (`--mode merge|replace`): validates JSONL line-by-line before writing (reporting exact line errors without mutating storage), deduplicates idempotently by memory ID and active content hash, and enforces `REX_ALLOWED_ROOTS` and `REX_MAX_AUTHORITY`.
- Safe `repo_id` mapping and cross-repository import guards: `--import` rejects cross-`repo_id` files by default (`REPO_ID_MISMATCH`) unless `--from-repo <old_id>` or `--allow-repo-remap` is provided; `--map-repos` lists existing databases in `REX_MEMORY_DIR/repos` read-only, proposes old-to-new `repo_id` matches by slug and existing workspace files, requires `--confirm` (`CONFIRMATION_REQUIRED`) before merging, and preserves the source database unless `--delete-source` is also confirmed.
- Fail-safe automatic pre-migration SQLite backups (`repos/<repo_id>/backups/memory.v<from>-to-v<to>.<timestamp>.bak.db`) using consistent `VACUUM INTO` snapshots with `REX_MAX_BACKUPS` retention (default `5`), aborting migration with `PRE_MIGRATION_BACKUP_FAILED` before any DDL or write if backup creation fails.
- Opt-in read-only `check_integrity` parameter on `memory_status` (default `false`) and `--check-integrity` CLI, validating SQLite `PRAGMA integrity_check`, `PRAGMA foreign_key_check`, `memories_fts` row/content consistency, and orphan entity/edge/`superseded_by` links without modifying storage.

### Changed

- Tightened `src/core/code-extractor.ts` hygiene (ADR 0004 #7): suppresses ecosystem proper nouns (e.g. `LangChain`, `DevOps`, `WebSocket`, `OpenAI`, `CircleCI`, `GraphQL`, `HuggingFace`, `FastAPI`, `RabbitMQ`, `CloudFlare`) and generic prose compounds (`readOnly`, `dryRun`, `filePaths`, `fileName`, etc.) from unbackticked heuristic extraction while preserving explicit caller `symbols` and backticked code references (`extracted`, still skipping paths and file extensions), filters web hostnames/domains from `FILE_PATH_REGEX`, and deduplicates intra-memory case collisions by provenance precedence (`explicit > extracted > heuristic`). Reduces `autoExtractedSymbolsPerMemory` by `50.0%` (`0.2020 -> 0.1010`) and `knownNoiseSymbolsPerMemory` by `100.0%` (`0.0808 -> 0.0000`) on `bench/corpus.json` (`corpusVersion: 3`) with no `recall@5` regression; `entities.normalized_name` stays lowercased after `case_collision` (`q75`–`q78`) evaluation (`R@1 = 1.0000`).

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

[Unreleased]: https://github.com/raja-yami/rex-memory-mcp/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/raja-yami/rex-memory-mcp/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/raja-yami/rex-memory-mcp/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/raja-yami/rex-memory-mcp/compare/9e0f5c6...v0.1.1
[0.1.0]: https://github.com/raja-yami/rex-memory-mcp/commit/9e0f5c6
