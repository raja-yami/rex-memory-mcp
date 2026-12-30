# Changelog

All notable changes to this project are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Entries for released versions come from the git history and the README upgrade notes.

## [Unreleased]

### Added

- `docs/TRUST-MODEL.md`: trust assumptions for `project_path`, `source_authority`, and per-repository isolation.
- README warning against changing `REX_EMBEDDING_MODEL` or `REX_EMBEDDING_DIMS` on an existing database.
- `.verdictgate.json` with `typecheck`, `build`, and `test` gates.
- `tests/pending/embedding-dimension.test.mjs` and `npm run test:pending`. The test reproduces a known bug (`memory_status` reports the configured dimension while the vector index keeps the old one) and fails until the bug is fixed. It is not part of `npm test`.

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
