# Rex Memory MCP trust model

Status: describes v0.5.0 behavior (unreleased), derived from `src/core/repo-resolver.ts`, `src/core/trust.ts`, `src/types/schemas.ts`, and `src/pipeline/stage3-conflict.ts`. Items marked "Planned" are not implemented.

## Model files and language

The default MiniLM profile recommends English. Opt-in multilingual-e5-small
accepts Indonesian, English and mixed text with the same trust and secret
checks. REX_BLOCK_SECRETS remains off by default. Inference runs locally,
but initial model loads may contact Hugging Face. REX_OFFLINE_ONLY=1 or true
disables remote loading and requests local files only. Trust the model cache
and restrict write access. Missing files leave interactive search lexical,
while --warmup and --reindex require a working model. Profile changes require
--reindex even at equal dimensions because input prefixes affect vectors.

## Assumption: one trusted local client

Rex is a stdio MCP server. It runs as a child process of one local MCP client (an editor or coding agent) under the same operating-system user. There is no network listener, no authentication, and no per-client identity. Anything the client sends is treated as coming from the user.

Rex is not designed for:

- Several mutually untrusted clients sharing one data directory.
- Exposure over a network or through a proxy.
- Running with an agent whose prompts or tool calls you do not trust to write to every project on the machine.

Anyone who can run the server process, or read and write `REX_MEMORY_DIR`, can read and change every stored memory.

## `project_path` is a client-supplied selector

`project_path` chooses which repository database a call reads and writes. Rex resolves the project in this order (`RepoResolver.resolve`):

1. The `project_path` argument, if present. A `file://` URI is accepted.
2. The first workspace root the MCP client advertises (`roots/list`).
3. The server's working directory.

Rex then walks up from that path (at most 25 levels) to find a `.git` entry and uses the Git root. If no `.git` is found, it uses the path itself. The `repo_id` is a slug plus a 12-character hash of the canonical root (and of the `origin` remote when one exists).

What this means for trust:

- Rex does not check that `project_path` is inside a workspace, belongs to the current user, or is related to the caller's task. Any existing or non-existing path is accepted. A client can read or write the memory of any other project on the machine by naming its path.
- Input validation only checks shape: non-empty, at most 4096 characters, no null bytes.
- The upward `.git` search stops at the home directory and the temp directory. A path that starts inside the temp directory never searches outside it.
- Path normalization (real path, lowercase on Windows) exists so one project maps to one `repo_id`. It is not an access check.

### Option: `REX_ALLOWED_ROOTS`

Off by default. When set, Rex only accepts a project whose root is the same as, or inside, one of the listed roots. Without it, behavior is as described above.

- Format: absolute paths separated by the platform delimiter (`;` on Windows, `:` on Linux and macOS). A relative entry stops the server at start. Unset or empty turns the option off.
- The check runs inside the resolver on every path that selects a project, whatever its source: `project_path`, the first MCP workspace root, the server working directory, the two `memory://` resources, and `--reindex --project`. It runs twice: on the path as given (before Rex reads any `.git` file), and on the Git root Rex would use. If the Git repository starts above an allowed root, the call is rejected.
- Paths are compared in the canonical form Rex already uses: real path, `..` resolved, lowercase on Windows only. A path that does not exist yet is resolved through its closest existing parent, so `<root>/link/new` with `link` pointing outside is rejected. A symlink that cannot be resolved is treated as outside.
- A rejected call fails with `PROJECT_PATH_NOT_ALLOWED` before anything is read from the project or written. The message repeats the path the client sent. When the Git root of that path is what fails, it also names that root, which is an ancestor of the path already sent. It never lists the allowed roots. Memories are stored per repository, so the repository root is the unit of access: an operator who lists only a subfolder of a monorepo gets a rejection on every call, and the message says which Git root failed.

What it does not do: it does not authenticate the client, and it does not protect a path inside an allowed root from another client that is also allowed to use it. Roots are read when the server starts. Changing the variable needs a restart.

## `source_authority` is a client-supplied claim

Each stored entry carries `source_authority`: `user_explicit` (rank 3), `verified_code` (rank 2), or `agent_inferred` (rank 1, the default). The client sets it in the `memory_store` payload. Rex cannot verify that a user actually approved an entry or that code was actually checked.

The value only affects conflict handling (`stage3-conflict.ts` and `validateSupersedeTargets`):

- An entry with a `topic_key` supersedes an active entry on the same topic when its rank is equal or higher. A lower-rank entry does not overwrite it. It is reported as an `authority_mismatch` conflict instead.
- `supersedes_ids` is rejected when the new entry has lower authority than any target.
- A high vector similarity (at least 0.94) with shared file or symbol supersedes only when the new rank is equal or higher.
- `memory_resolve_conflict` is the explicit path for overriding. It is a normal tool call and has no extra confirmation.

So authority is a safeguard against accidental overwrite by a well-behaved agent. It is not a security boundary. A client that sets `user_explicit` on its own entries can supersede anything below or at that rank.

### Option: `REX_MAX_AUTHORITY`

Off by default. Set it to `user_explicit`, `verified_code`, or `agent_inferred` (letter case and surrounding spaces are ignored). It is the highest `source_authority` a client may send. Any other value stops the server at start and the message lists the valid values.

- Only `memory_store` takes an authority from the client (`entries[].source_authority`). A test lists the tool schemas and fails if another tool gains such a field.
- Rex rejects, it does not lower (`docs/decisions/0003-reject-excess-authority.md`). If any entry in a batch is above the limit, the whole call fails with `AUTHORITY_EXCEEDS_LIMIT` before the project is resolved, anything is embedded, or anything is written. The message names the field (`entries[i].source_authority`), the value sent, the limit, and how to fix it: send a lower value, or have the operator change `REX_MAX_AUTHORITY`. An entry without `source_authority` counts as `agent_inferred`.
- The supersede rules in `stage3-conflict.ts` are unchanged.

Limits that remain:

- The client still chooses the authority. The option only caps the highest level it can claim. A client can send the cap value on every entry. This is why neither option makes Rex safe for clients that do not trust each other.
- `memory_resolve_conflict` takes no authority from the client. A `resolution: "merge"` entry is created by Rex as `user_explicit`, capped at `REX_MAX_AUTHORITY` (task 1.14). Without the limit it stays `user_explicit`, as in 0.1.x. A merge of memories stored above the limit (for example before the limit was set) is rejected with `AUTHORITY_EXCEEDS_LIMIT` and changes nothing (task 1.15), because the new entry cannot carry their authority. `keep_winner` and `invalidate_all` are still allowed. The caller still chooses the merged content, so a merge can replace the text of a lower-authority memory with the caller's own text.
- Entries stored before the option was set keep the authority they have.

### The two options do not make Rex safe for untrusted clients

`REX_ALLOWED_ROOTS` limits where a client can read and write. `REX_MAX_AUTHORITY` limits the highest authority a client can claim. Neither identifies a client, separates two clients from each other, or checks that a claim is true. Rex still assumes one trusted local client. They reduce the damage a confused or over-eager agent can do.

## Isolation between repositories is storage separation only

Each repository has its own SQLite file at `<REX_MEMORY_DIR>/repos/<repo_id>/memory.db`. Queries run against one repository's database, so retrieval does not mix repositories.

This is separation of data, not access control:

- All databases are ordinary files readable by the same OS user.
- The client chooses the repository (see `project_path`).
- Enable `REX_BLOCK_SECRETS=1` or `true` to reject a whole store batch, merge or JSONL import before database writes. A match raises `SECRET_DETECTED` with a fixed category and field. Errors and logs omit the matched value.
- The `memory_store` schema accepts optional strings `topic` and `reasoning` in both modes. Rex screens them when enabled and always discards them before storage. Screening also covers content, topic_key, tags, file paths, symbols and session ID. Entry errors use zero-based paths such as `entries[2].topic`. The batch-level `session_id` has no index.
- Merge errors name `merged_content` or `merged_topic_key`. Import checks decoded fields before opening the write adapter and reports `line N` (one-based, including blank lines) and a safe field label. Unknown keys appear as `import record`.
- This **best-effort pattern filter** targets PEM private key headers, AWS, GitHub, OpenAI, Anthropic, Slack, Stripe live and Google tokens, database URIs with passwords and long literal bearer headers. Encoded or unfamiliar credentials can pass. Existing records and exports may still contain sensitive text.
- Memory content is stored and returned as text. Credential screening is off by default. Do not store credentials or personal data in memories.
- Retrieved memories enter the agent's context. Stored text can contain instructions, so treat it as untrusted data when an agent reads it.

## Read-path behavior and tool annotations

In v0.1.1, `memory_status` was annotated read-only but opened the database through the normal initialization path. On a new repository that created the database file, and on an old one it migrated the schema.

From the Phase 1B changes on, `memory_status` and `memory_prune` with `dry_run: true` open the database through a read-only connection (`docs/decisions/0002-readonly-inspection-path.md`). They create no directory or file, run no migration, and do not load `sqlite-vec`. A repository without a database is reported as `not_initialized`, and a database still at schema version 2 is reported with `migrationPending: true`. When a live writer holds the database in WAL mode, the reader only updates the shared-memory `-shm` file that every WAL reader uses. `memory.db` and the `-wal` file are not changed. When no other process has the database open, it is opened `immutable`, which creates no side file at all. A writer that starts in the instant between that check and the end of the read can make that one answer stale or inconsistent. Nothing is written by the reader in either case.

Annotations a client sees: `memory_status` is read-only and idempotent. `memory_prune` is not read-only, because `dry_run: false` archives memories. `memory_retrieve` is not read-only (`readOnlyHint: false`), because it increments `access_count` on returned memories and creates or migrates the database on first use. Its `idempotentHint` is `false` because uncached retrievals can increment the counter repeatedly. A hot-cache hit skips that write. No tool is annotated destructive: memories are archived, superseded or invalidated, never deleted, and the audit log is kept.

When `memory_status` is called with `check_links: true` (off by default, ADR 0004 #4/#6/#7), Rex reads original-case `file_paths_json` from active, non-expired memories over the same read-only SQLite connection and checks whether each unique path still points to a regular file under `canonicalRoot`. It walks path segments with `fs.lstatSync` (caching intermediate ancestor directories), never follows symlinks or directory junctions (so escaping links and `..` segments cannot probe file existence outside `canonicalRoot`), never spawns `child_process`, caps inspections at 500 unique file paths per call, and caps total `fs.lstatSync` calls (including bounded ancestor directory checks) at `4x` the unique-path limit (up to 2,000 calls by default). When either cap is reached, `truncated: true` and `uncheckedCount` mark the scan as partial. The result in `linkHealth` is advisory only and never archives, deletes, or re-scores memories.

## Embedding index maintenance and data export/import are command-line only

`rex-memory-mcp --reindex` rebuilds a repository's vector index and may download the embedding model. Similarly, `--export`, `--import`, `--map-repos`, and `--report` operate on local files or diagnostic stdout from the command line only, so a connected MCP client cannot write arbitrary export files, replace a database, or inspect sibling repositories. `--export`, `--report`, and `--map-repos` (without `--confirm`) use the read-only inspection path (ADR 0002), never create or migrate databases, and enforce `REX_ALLOWED_ROOTS`. `--report` prints to `stdout` only (never writes files to disk and has no `--out` option), keeps both `--check-links` and `--check-integrity` opt-in (`integrityCheck: "skipped"` when `--check-integrity` is omitted), and includes an explicit privacy warning in both Markdown (`> [!WARNING]`) and JSON (`warning`) outputs because previews contain unredacted memory text. When `--report --check-links` hits the 500-unique-path / 2,000-`lstatSync` cap, both JSON and Markdown outputs explicitly mark the scan as partial (`truncated: true`, `uncheckedCount`). Markdown exports include front matter and an explicit privacy warning because stored memory text is unredacted. `--import` validates every JSONL line before writing, enforces `REX_ALLOWED_ROOTS` and `REX_MAX_AUTHORITY`, and rejects cross-`repo_id` imports with `REPO_ID_MISMATCH` unless `--from-repo <old_repo_id>` or `--allow-repo-remap` is passed. `--map-repos --from <old_repo_id>` requires `--confirm` (`CONFIRMATION_REQUIRED`) and preserves the source database unless `--delete-source` is also explicitly confirmed. Before any schema migration on an existing database, Rex writes a fail-safe snapshot to `repos/<repo_id>/backups/` (capped by `REX_MAX_BACKUPS`, default `5`) and aborts with `PRE_MIGRATION_BACKUP_FAILED` without modifying `memory.db` if the backup cannot be created. `memory_status` also supports opt-in `check_integrity: true` (and CLI `--check-integrity`) for read-only SQLite, FTS5, foreign-key, and orphan verification. An embedding model mismatch (see `embeddingEngine.indexStatus` in `memory_status`) only turns vector search off. It does not delete or change stored memories.

## Recommendations

- Use Rex with clients and agents you already trust with your files.
- Keep `REX_MEMORY_DIR` inside your user profile and do not share it.
- Tell agents to omit secrets from memory content.
- Review `source_authority: user_explicit` entries when they come from an agent.
- Set `REX_ALLOWED_ROOTS` to the directories you work in, and `REX_MAX_AUTHORITY=verified_code` or `agent_inferred` when agents should not claim user approval. Both are off until you set them.
