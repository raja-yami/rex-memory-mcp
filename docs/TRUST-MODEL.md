# Rex Memory MCP trust model

Status: describes v0.1.1 behavior, derived from `src/core/repo-resolver.ts`, `src/types/schemas.ts`, and `src/pipeline/stage3-conflict.ts`. Items marked "Planned" are not implemented.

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

Planned: an allow-list of roots (`REX_ALLOWED_ROOTS`, plan task 1.10).

## `source_authority` is a client-supplied claim

Each stored entry carries `source_authority`: `user_explicit` (rank 3), `verified_code` (rank 2), or `agent_inferred` (rank 1, the default). The client sets it in the `memory_store` payload. Rex cannot verify that a user actually approved an entry or that code was actually checked.

The value only affects conflict handling (`stage3-conflict.ts` and `validateSupersedeTargets`):

- An entry with a `topic_key` supersedes an active entry on the same topic when its rank is equal or higher. A lower-rank entry does not overwrite it. It is reported as an `authority_mismatch` conflict instead.
- `supersedes_ids` is rejected when the new entry has lower authority than any target.
- A high vector similarity (at least 0.94) with shared file or symbol supersedes only when the new rank is equal or higher.
- `memory_resolve_conflict` is the explicit path for overriding. It is a normal tool call and has no extra confirmation.

So authority is a safeguard against accidental overwrite by a well-behaved agent. It is not a security boundary. A client that sets `user_explicit` on its own entries can supersede anything below or at that rank.

Planned: a cap on the authority accepted from payloads (`REX_MAX_AUTHORITY`, plan tasks 1.11 and 1.12).

## Isolation between repositories is storage separation only

Each repository has its own SQLite file at `<REX_MEMORY_DIR>/repos/<repo_id>/memory.db`. Queries run against one repository's database, so retrieval does not mix repositories.

This is separation of data, not access control:

- All databases are ordinary files readable by the same OS user.
- The client chooses the repository (see `project_path`).
- Memory content is stored and returned as text. Rex does not scan it for secrets. Do not store credentials or personal data in memories.
- Retrieved memories enter the agent's context. Stored text can contain instructions, so treat it as untrusted data when an agent reads it.

## Read-path behavior and tool annotations

In v0.1.1, `memory_status` was annotated read-only but opened the database through the normal initialization path. On a new repository that created the database file, and on an old one it migrated the schema.

From the Phase 1B changes on, `memory_status` and `memory_prune` with `dry_run: true` open the database through a read-only connection (`docs/decisions/0002-readonly-inspection-path.md`). They create no directory or file, run no migration, and do not load `sqlite-vec`. A repository without a database is reported as `not_initialized`, and a database still at schema version 2 is reported with `migrationPending: true`. When a live writer holds the database in WAL mode, the reader only updates the shared-memory `-shm` file that every WAL reader uses. `memory.db` and the `-wal` file are not changed. When no other process has the database open, it is opened `immutable`, which creates no side file at all. A writer that starts in the instant between that check and the end of the read can make that one answer stale or inconsistent. Nothing is written by the reader in either case.

Annotations a client sees: `memory_status` is read-only and idempotent. `memory_prune` is not read-only, because `dry_run: false` archives memories. `memory_retrieve` is not read-only (`readOnlyHint: false`), because it increments `access_count` on returned memories and creates or migrates the database on first use. Its `idempotentHint` stays `true`, although repeated calls change `access_count`. No tool is annotated destructive: memories are archived, superseded or invalidated, never deleted, and the audit log is kept.

## Embedding index maintenance is command-line only

`rex-memory-mcp --reindex` rebuilds a repository's vector index and may download the embedding model. It is not an MCP tool, so a connected client cannot start it. The person who runs the server decides when to rebuild. An embedding model mismatch (see `embeddingEngine.indexStatus` in `memory_status`) only turns vector search off. It does not delete or change stored memories.

## Recommendations until the planned options exist

- Use Rex with clients and agents you already trust with your files.
- Keep `REX_MEMORY_DIR` inside your user profile and do not share it.
- Tell agents to omit secrets from memory content.
- Review `source_authority: user_explicit` entries when they come from an agent.
