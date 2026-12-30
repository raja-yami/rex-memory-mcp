# Changelog

All notable changes to this project are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Entries for released versions come from the git history and the README upgrade notes.

## [Unreleased]

### Added

- `rex_meta` table recording the embedding model, dimension, and embedding schema version of each database. `memory_status` now reports the stored index in `embeddingEngine.indexStatus` (`ok`, `mismatch_dims`, `mismatch_model`), `indexDimensions`, and `indexModel`. `dimensions` and `modelId` still show the configuration.
- `rex-memory-mcp --reindex [--project <path>]` rebuilds the vector index of one repository with the configured model. It is command-line only, refuses `bm25-only` mode, and swaps the index in one transaction.
- `notice` field in `memory_retrieve` and `memory_status` results, present only when the vector index does not match the configured model or dimensions. It names the cause and the `--reindex` command. With an `ok` index the output is unchanged. In `memory_retrieve` the notice is counted in `max_tokens`. ADR in `docs/decisions/0001-index-mismatch-notice.md`.
- Tests for index mismatch, reindex, and migration from v0.1.1 databases, with SQL-dump fixtures in `tests/fixtures/` and the script that regenerates them.
- `docs/TRUST-MODEL.md`: trust assumptions for `project_path`, `source_authority`, and per-repository isolation.
- `.verdictgate.json` with `typecheck`, `build`, and `test` gates.

### Changed

- Database schema version is now 3. Opening a 0.1.x database migrates it in one transaction and only adds `rex_meta`. The migration records `Xenova/all-MiniLM-L6-v2` and the dimension of the existing vector table.
- If the configured model or dimension differs from the stored index, Rex logs one warning per database, answers with BM25 and graph search only, and stores new memories as `pending` without writing vectors. Before, a changed `REX_EMBEDDING_DIMS` made `memory_status` report the new value while the index kept the old one.
- `tests/embedding-dimension.test.mjs` runs in `npm test`. It reproduces the changed-dimension bug and checks `indexDimensions` and `indexStatus`.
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

[Unreleased]: https://github.com/raja-yami/rex-memory-mcp/compare/v0.1.1...HEAD
[0.1.1]: https://github.com/raja-yami/rex-memory-mcp/compare/9e0f5c6...v0.1.1
[0.1.0]: https://github.com/raja-yami/rex-memory-mcp/commit/9e0f5c6
