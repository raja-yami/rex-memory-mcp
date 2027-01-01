[![M8ven Score](https://m8ven.ai/badge/mcp/raja-yami-rex-memory-mcp-8eekzf?v=7d3b8c088b166d1d1e3454d50164a1a0)](https://m8ven.ai/mcp/raja-yami-rex-memory-mcp-8eekzf?s=readme)

# Rex Memory MCP (`rex-memory-mcp`)

Rex Memory is a local MCP server that helps coding agents recall project decisions, conventions, and past fixes. It communicates over stdio and stores each repository's memories in a separate SQLite database. No external database or local LLM is required.

## Quick Start

Running the built server requires Node.js **>=22.13.0**. To build from source, install Git, npm, and a Node.js release supported by `tsup` (`^22.18.0 || ^24.11.0 || >=26.0.0`). Clone the repository and build the server in Bash or PowerShell 7+. In Windows PowerShell 5.1, run the two commands joined by `&&` on separate lines.

```bash
git clone https://github.com/raja-yami/rex-memory-mcp.git && cd rex-memory-mcp
npm ci
npm run build
```

### Optional model warmup

Warmup downloads and verifies the default quantized ONNX model (about 24 MB including tokenizer) before your first session. If you skip it, keyword search remains available while the model loads in the background. For offline keyword search, skip warmup and set `REX_EMBEDDING_MODE` to `bm25-only`.

**Bash**

```bash
npm run warmup
```

**PowerShell** (when Windows system certificates are needed)

```powershell
$env:NODE_OPTIONS="--use-system-ca"; npm run warmup
```

Use plain `npm run warmup` in PowerShell if you don't need system certificates. The optional flag requires a Node.js version that supports `--use-system-ca` and the environment setting persists for the current shell session.

### MCP Client Configuration (`mcpServers`)

Add this entry to your client's MCP configuration. Replace the example path with the absolute path to the **built server**, even when working in a different project. On Windows, forward slashes work in JSON, for example `C:/Tools/rex-memory-mcp/dist/index.js`.

```json
{
  "mcpServers": {
    "rex-memory": {
      "command": "node",
      "args": ["/absolute/path/to/rex-memory-mcp/dist/index.js"],
      "env": {
        "REX_EMBEDDING_MODE": "onnx"
      }
    }
  }
}
```

On Windows, optionally add `"NODE_OPTIONS": "--use-system-ca"` inside `env` if the client also needs system certificates. Restart the client and call `memory_status` to check the active repository.

**After npm publish only**, you can replace the local command and arguments with `"command": "npx"` and `"args": ["-y", "rex-memory-mcp"]` to run `npx -y rex-memory-mcp` from the registry.

## Recommended Agent Rules (Automatic Usage)

Paste this block into your agent's global rules, such as Antigravity's `GEMINI.md`, Claude Code's `CLAUDE.md`, or Cursor Rules. The client must have Rex Memory enabled and allow tool calls.

```markdown
### Rex Memory Protocol

- At the start of each coding task, call memory_retrieve with a concise
  query in the configured profile language about the task. Include active_files when known.
- For both tools, set project_path to the absolute root of the project
  being worked on. Verify retrieved facts against current code and instructions.
- Before finishing, call memory_store when you have new verified facts or
  decisions worth reusing. Send entries with content and tier. Use working
  for current plans, episodic for bug fixes, semantic for design decisions,
  and procedural for conventions.
- Use technical English by default and in bm25-only mode. With ONNX and
  multilingual-e5-small, use Indonesian, English or mixed text. If retrieval
  reports keyword fallback or index mismatch, include exact inflected forms or English terms. Keep entries under 180 tokens. Reuse the same
  topic_key when revising a decision. Skip duplicates, secrets and personal data.
- Leave source_authority at its default (agent_inferred) unless the user stated
  or approved the fact (user_explicit) or you confirmed it in code or tests
  (verified_code). If memory_store fails with AUTHORITY_EXCEEDS_LIMIT, resend
  the whole batch with source_authority at or below the limit named in the error.
- On SECRET_DETECTED, remove credentials from the indicated field before retrying. Never echo the value.
```

## Storage and search

Rex selects the project from `project_path`, the first MCP workspace root, or the server's working directory, in that order. Databases live under `repos/<repo_id>/memory.db` in `REX_MEMORY_DIR`. The shared model cache lives under `models/`. Rex assumes one trusted local client. See [docs/TRUST-MODEL.md](docs/TRUST-MODEL.md) for what `project_path` and `source_authority` do and do not protect.

Search combines BM25, vector similarity, and related files and symbols. SQLite FTS5 uses the `unicode61` tokenizer so individual parts of paths and dotted topic keys are searchable. When an older database opens, Rex automatically rebuilds the legacy search index from existing memories in a transaction and moves it to the current schema version (`PRAGMA user_version = 4`).

A missing `memories_fts` table is rebuilt on open, whatever schema version the database records. On first open, the active-hash index migration archives expired entries and older duplicates, preferring higher authority.

**Upgrading to 0.1.1.** Remote paths retain case and non-default ports. Shared clones and linked worktrees use the origin name instead of the local folder name. On macOS and Linux, local paths retain case. These changes can select a different `repo_id` for existing projects. Check `memory_status` before storing new memories. Existing database directories are not moved or merged automatically.

## MCP Tools & Resources

| Tool / Resource | Purpose |
| :--- | :--- |
| `memory_store` | Atomically ingest 1–20 facts in the configured language across `working`, `episodic`, `semantic`, or `procedural` layers with dedup, authority-checked `topic_key` superseding for non-episodic entries, and conflict detection. |
| `memory_retrieve` | Hybrid search with BM25, file/symbol links and available vectors. `max_tokens` (100–8,000, default `1200`) limits the estimated size of the complete JSON text response, including metadata. File and symbol lists may be shortened and items omitted. When `omittedCount > 0`, optional `tokensIfAll` estimates the budget required to return all candidates without omitting any (omitted when `omittedCount === 0`). Actual model token counts can differ. |
| `memory_resolve_conflict` | Reconcile ambiguous conflicts or merge/invalidate outdated plans in one audited transaction. |
| `memory_prune` | Apply TTL expiration, deduplication and optional aggressive episodic decay atomically. Pending vectors are backfilled separately when ONNX is ready and `dry_run` is false. `prepare_consolidation` also lists clusters. `dry_run: true` counts what a real prune would archive through a read-only connection. It writes nothing, creates no database, and does not migrate an old one. For a repository with no database it returns zero counts and `status: "not_initialized"`. |
| `memory_status` | Read-only. It never creates, migrates or writes a database. For a repository with no database it returns `status: "not_initialized"` with the `repoId`, the expected `dbPath` and the configured embedding model. For a database still at schema version 2 it reports `schemaVersion: 2` and `migrationPending: true`; the migration runs on the first store, retrieve, resolve or non-dry-run prune. Inspect `repo_id`, SQLite statistics, the `sqliteVecEnabled` flag, active counts by tier, process-wide query cache hit rate and embedding state. `embeddingEngine.modelId` and `dimensions` show the configuration. `indexModel`, `indexDimensions` and `indexStatus` (`ok`, `mismatch_dims`, `mismatch_model`) show the vector index stored in the database. By default it does not run an integrity check. When the index does not match the configuration, the result also carries a `notice` string (see below). With opt-in `check_links: true` (default `false`), it runs an advisory read-only filesystem check on up to 500 unique original-case `file_paths` across active, non-expired memories under `canonicalRoot`, walking path segments via `fs.lstatSync` (with bounded ancestor directory checks up to `4x` the unique-path limit, i.e., 2,000 calls) without following symlinks or directory junctions, returning `linkHealth: { checked, missing, truncated, uncheckedCount }` (omitted when `check_links` is off or the repository is `not_initialized`; `truncated: true` and `uncheckedCount` mark partial scans). With opt-in `check_integrity: true` (default `false`), it runs a read-only SQLite `PRAGMA integrity_check`, foreign-key check, `memories_fts` row/content consistency check, and orphan entity/edge/`superseded_by` scan, returning `integrity: { ok, sqliteIntegrity, foreignKeys, ftsIndex, orphans }` (omitted when `check_integrity` is off or the repository is `not_initialized`). |
| `memory://current/overview` | Compact JSON snapshot of active procedural rules, semantic architecture facts, and current working focus. |
| `memory://current/conflicts` | Up to 25 active memories flagged with unresolved conflicts, most recently updated first. |

**Tool annotations.** Clients may use the MCP annotations to decide whether to ask before running a tool. `memory_status` is `readOnlyHint: true`, `idempotentHint: true`, `destructiveHint: false`. It opens the database read-only, so it creates, migrates and writes nothing; tests compare every file in the repository directory before and after. `memory_prune` is `readOnlyHint: false` because `dry_run: false` archives memories. With `dry_run: true` it uses the same read-only path and writes nothing. `memory_retrieve` has `readOnlyHint: false` and `idempotentHint: false` because uncached retrieval increments `access_count` on the memories it returns and may create or migrate the database on first use. A client that asks before running tools that are not read-only may prompt on every retrieve call. If you accept that bookkeeping write, approve `memory_retrieve` permanently in your client. `memory_store` and `memory_resolve_conflict` write. None of the tools is annotated `destructiveHint: true`: archived, superseded and invalidated memories keep their text and audit history.

---

## Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `REX_MEMORY_DIR` | Windows: `%LOCALAPPDATA%\rex-memory` (fallback `~\AppData\Local\rex-memory`)<br>macOS: `~/Library/Application Support/rex-memory`<br>Linux and other platforms: `$XDG_DATA_HOME/rex-memory` (fallback `~/.local/share/rex-memory`) | Root directory for per-repo databases and shared ONNX cache. |
| `REX_EMBEDDING_PROFILE` | `default` | MiniLM or opt-in `multilingual-e5-small` (see Embedding profiles). |
| `REX_OFFLINE_ONLY` | `false` | Set to `1` or `true` to restrict model loading to local files. |
| `REX_EMBEDDING_MODE` | `onnx` | `onnx` (lazy q8 ONNX + BM25 fallback) or `bm25-only`. |
| `REX_EMBEDDING_MODEL` | `Xenova/all-MiniLM-L6-v2` | HuggingFace ONNX feature-extraction model. Set it before the first use of a database. Changing it on an existing database disables vector search until you run `--reindex` (see below). |
| `REX_EMBEDDING_DIMS` | `384` | Vector dimensions matching `REX_EMBEDDING_MODEL`. Changing it on an existing database disables vector search until you run `--reindex` (see below). |
| `REX_EMBEDDING_IDLE_MS` | `300000` | Idle delay in ms after the last inference finishes before releasing the ONNX pipeline. |
| `REX_MAX_ACTIVE_REPOS` | `3` | Maximum open repository databases per process. |
| `REX_HOT_CACHE_MAX_ITEMS` | `250` | Maximum entries in the process-wide query LRU cache. |
| `REX_SQLITE_CACHE_KIB` | `16000` | SQLite page cache target per open connection (16,000 KiB, about 16 MiB). |
| `REX_AUTO_PRUNE_INTERVAL` | `25` | Stored entries per open repo before scheduling maintenance. A batch counts each entry, including duplicates. Eviction resets the counter. |
| `REX_SQLITE_BUSY_TIMEOUT_MS` | `5000` | SQLite `busy_timeout` (ms) for multi-window concurrency. |
| `REX_SHARE_WORKTREES` | `false` | Set `true` to share one `repo_id` across clones/worktrees with identical git origin. |
| `REX_ENABLE_2HOP` | `false` (off) | Set `1` or `true` to enable bounded 2-hop `WITH RECURSIVE` graph expansion during `memory_retrieve` across shared non-hub entities (`degree <= 6`, non-topic) and `SUPERSEDES`/`CONFLICTS_WITH` edges (`+0.06` bonus, active memories only). |
| `REX_MAX_BACKUPS` | `5` | Maximum automatic pre-migration SQLite backups (`repos/<repo_id>/backups/memory.v<from>-to-v<to>.<timestamp>.bak.db`) retained per repository. |
| `REX_ALLOWED_ROOTS` | unset (off) | Absolute paths separated by `;` on Windows and `:` elsewhere. When set, a project must be inside one of them, whether it comes from `project_path`, the MCP workspace root, or the working directory. Others fail with `PROJECT_PATH_NOT_ALLOWED`. The check also applies to the Git root of the project, so listing only a subfolder of a repository rejects every call, and the error names that Git root. A relative entry stops the server at start. |
| `REX_MAX_AUTHORITY` | unset (no limit) | `user_explicit`, `verified_code`, or `agent_inferred`. Highest `source_authority` a `memory_store` entry may carry. One entry above it rejects the whole batch with `AUTHORITY_EXCEEDS_LIMIT` and stores nothing. Any other value stops the server at start. A `memory_resolve_conflict` merge stores its entry as `user_explicit`, capped at this limit. A merge of memories that were stored above the limit is rejected with `AUTHORITY_EXCEEDS_LIMIT` and changes nothing. Use `keep_winner` or `invalidate_all` for those. |
| `REX_BLOCK_SECRETS` | off | Set to `1` or `true` to reject likely credentials in a store batch, conflict merge or JSONL import before writing. `SECRET_DETECTED` identifies the category and field without exposing the value. |
| `REX_LOG_LEVEL` | `warn` | `debug`, `info`, `warn`, `error`, or `silent` (always emitted to `stderr`). |

Example MCP environment for a shared project with a single allowed repository and a low authority ceiling:

```json
{
  "env": {
    "REX_ALLOWED_ROOTS": "/srv/projects/example",
    "REX_MAX_AUTHORITY": "agent_inferred",
    "REX_BLOCK_SECRETS": "1"
  }
}
```

REX_BLOCK_SECRETS is a **best-effort pattern filter** for known token formats, private key headers, database credentials and literal bearer headers. Passing the filter does not guarantee that text is free of secrets. Remove credentials before submitting text. Existing data and exports are outside this check.

If `--import` rejects an older export, inspect `line N` (counting from 1) in a private copy, remove the credential and retry. The failed import leaves the database unchanged. If restoring the original is necessary and you accept the risk of storing credentials, explicitly set `REX_BLOCK_SECRETS=0` for that import only.

> **Trust options.** `REX_ALLOWED_ROOTS` and `REX_MAX_AUTHORITY` narrow what a client may do. They do not make Rex safe for clients that do not trust each other: the client still sends the authority and picks the project among the allowed roots. They are off by default, so 0.1.x behavior does not change. Details in [docs/TRUST-MODEL.md](docs/TRUST-MODEL.md).

> **Changing the embedding model or dimensions.** Rex records which model and dimension built the vector index of each database. If `REX_EMBEDDING_MODEL` or `REX_EMBEDDING_DIMS` no longer match, Rex keeps serving BM25 keyword and graph search, stops writing vectors (new memories stay `pending`), deletes nothing, and logs one warning per database. `memory_status` then reports `embeddingEngine.indexStatus` as `mismatch_dims` or `mismatch_model`. Either restore the previous values or rebuild the index with `--reindex` (below). If you used a non-default model on a 0.1.x database, expect this state right after upgrading until you run `--reindex` once (see "Upgrading from 0.1.x" below). The warning goes to `stderr`, which some editor clients do not show. So `memory_retrieve` and `memory_status` also return a `notice` string in that state. It names the cause and the two ways out (`--reindex`, or restoring the previous values). For a mismatch, use `rex-memory-mcp --reindex --project "PROJECT_ROOT"` with the active repository's absolute path in place of `PROJECT_ROOT`. An offline ONNX load failure also adds a notice. In `memory_retrieve` the notice counts toward `max_tokens`. When `max_tokens` is too small for the full text, a shorter notice is used, or none.

### Rebuilding the vector index (`--reindex`)

```bash
node dist/index.js --reindex --project /path/to/repo
```

`--reindex` re-embeds the active memories of one repository with the model set in `REX_EMBEDDING_MODEL` and `REX_EMBEDDING_DIMS`, replaces the vector table, and updates the recorded model. Without `--project` it uses the current directory. It needs `REX_EMBEDDING_MODE=onnx` and downloads the model if it is not cached and remote loads are allowed, so it refuses to run in `bm25-only` mode and when no database exists for the project. Memory text, history, and links are not changed. Only active memories get a new vector. Replaced and expired memories keep their text but lose their stored vector, so after a rebuild they are found by keyword (BM25) search only, not by meaning. The new index is built in memory first and swapped in one transaction, so a failure leaves the old index in place. Run it once per repository. It is a command-line option only. No MCP tool can start it. Afterwards `embeddingEngine.indexStatus` is `ok`.

**Upgrading from 0.1.x.** The first time a 0.1.x database is opened for writing, Rex creates a fail-safe pre-migration backup under `repos/<repo_id>/backups/` and migrates the database from schema version 2 to 3 in one transaction (adding `rex_meta`). If backup creation fails, migration aborts before modifying `memory.db`. The migration records `Xenova/all-MiniLM-L6-v2` as the model and the dimension of the existing vector table. If you had used another model on a 0.1.x database, run `--reindex` once so the record is correct.

### Exporting, importing, repo mapping, and integrity CLI commands

```bash
# Read-only export (JSONL for deterministic backup/round-trip, or single compact Markdown with privacy notice)
node dist/index.js --export --project /path/to/repo --format jsonl --out backup.jsonl
node dist/index.js --export --project /path/to/repo --format markdown --out MEMORY_EXPORT.md

# Validated, idempotent JSONL import (merge or replace; --mode replace requires --confirm and creates a pre-replace backup; cross-repo_id requires --from-repo or --allow-repo-remap)
node dist/index.js --import backup.jsonl --project /path/to/repo --mode merge
node dist/index.js --import backup.jsonl --project /path/to/repo --mode replace --confirm
node dist/index.js --import backup.jsonl --project /path/to/moved-repo --from-repo <old_repo_id>

# Discover existing databases and propose legacy -> new repo_id mappings (merges only with --confirm)
node dist/index.js --map-repos --project /path/to/moved-repo
node dist/index.js --map-repos --project /path/to/moved-repo --from <old_repo_id> --confirm

# Read-only SQLite, FTS5, foreign-key, and orphan integrity check
node dist/index.js --check-integrity --project /path/to/repo

# Deterministic read-only diagnostic report (stdout only; redirect output if you want a file)
# Markdown is the default; includes an unredacted-preview privacy warning.
# --check-links and --check-integrity are opt-in (skipped unless passed).
node dist/index.js --report --project /path/to/repo --check-links --mermaid
node dist/index.js --report --project /path/to/repo --check-integrity
node dist/index.js --report --project /path/to/repo --check-links --check-integrity --format json
```

> **Entity case-sensitivity.** Entity graph matching is case-insensitive (`entities.normalized_name` is stored lowercased), while original file and symbol casing is preserved in `memories.file_paths_json` and `symbols_json` (used by `check_links`).

### Restoring from a backup

Automatic backups (pre-migration `memory.v<from>-to-v<to>.<timestamp>.bak.db`, including `v3 -> v4` link provenance migration, and pre-replace `memory.pre-replace.<timestamp>.bak.db`) are stored under `<REX_MEMORY_DIR>/repos/<repo_id>/backups/`.

1. **Stop** any running Rex MCP server or editor client using that repository database.
2. Copy the current `memory.db` aside (if you want to keep it), remove any leftover `memory.db-wal` and `memory.db-shm` files, and copy the chosen `.bak.db` file to `<REX_MEMORY_DIR>/repos/<repo_id>/memory.db`.
3. Verify the restored database before reopening clients:

```bash
node dist/index.js --check-integrity --project /path/to/repo
```

## Development & Testing

After `npm ci`, run these checks from the repository root. Build before testing so the tests use the latest compiled code.

```bash
npm run typecheck
npm run build
npm test
```

`npm pack` and `npm publish` run `npm run build` through `prepack`.

## License

[MIT](LICENSE).

## Embedding profiles

| REX_EMBEDDING_PROFILE | Model (q8) | Dimensions | Query / document prefixes | Approx. download |
|---|---|---:|---|---:|
| default | Xenova/all-MiniLM-L6-v2 | 384 | none | 24 MB |
| multilingual-e5-small | Xenova/multilingual-e5-small | 384 | `query: ` / `passage: ` | 135 MB |

Set REX_OFFLINE_ONLY=1 or true to forbid remote model loads. A missing cache leaves interactive retrieval in BM25-only mode.

For Indonesian, English or mixed queries and facts, set
REX_EMBEDDING_PROFILE=multilingual-e5-small and restart the MCP server.
Rex adds the prefixes internally, including during backfill and reindex.
Explicit nonblank REX_EMBEDDING_MODEL and REX_EMBEDDING_DIMS override
the profile's model and dimensions independently. The prefixes remain.
Unset old overrides when switching. Unknown profiles, reserved #profile=
in model IDs and malformed dimensions (integer required, minimum 16)
stop startup. Verify custom dimensions with --warmup before first use.

Default IDs stay compatible with existing unprefixed indexes. A non-default
profile appends #profile= followed by its ID to the model ID stored in rex_meta.
Changing profiles yields mismatch_model at equal dimensions. Back up first,
then run rex-memory-mcp --reindex --project /absolute/path with the new
settings for each repo and confirm memory_status reports ok. Restore the
old profile and overrides to use the old index before rebuilding.

For an offline machine, prefill REX_MEMORY_DIR/models with --warmup
while online or copy a trusted cache. Offline ONNX cache misses log a warning on background load and add a
`notice` to status and to BM25 retrieval when the response budget allows.
Run `--warmup` online with offline mode off or prepare the local cache. Blocking warmup and reindex fail without a usable model.
Cached Windows measurements added 88 MiB RSS for MiniLM and 393 MiB for E5.
Prefer MiniLM or BM25-only on tight memory budgets. See [measurements](bench/README.md).

### Indonesian lexical search

SQLite schema v4 keeps FTS5 unicode61. It does not stem Indonesian words.
A search for `simpan` misses `menyimpan`, `tersimpan` and `penyimpanan`.
Rex uses prefix matching for tokens of at least three characters, so
`penyimpan` can match `penyimpanan`. Hyphens separate repeated tokens in
`file-file` and `ubah-ubah`. A single word can also match an unrepeated word.
Rex searches adjacent phrases and component terms for paths and symbols
like `src/data-cache.ts` and `node:sqlite`. It can find mixed text such as
`saat build` by shared tokens. BM25 does not translate between languages.

With E5 loaded and the vector index current, semantic matches can recover
some missing lexical hits. In a separate probe on the 18 mixed memories,
`simpan` returned no BM25 hits. E5 hybrid ranked the storage fact
(`Penyimpanan arsip memakai volume terenkripsi.`) second after the theme
preference. This probe is outside the scored splits. Include context or
the exact inflected form when precision matters.
