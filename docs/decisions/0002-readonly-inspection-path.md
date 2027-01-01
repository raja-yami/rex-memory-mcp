# ADR 0002: Read-only inspection path for `memory_status` and `memory_prune` dry runs

Status: accepted (tasks 1.7 to 1.9, Phase 1B PR A)

## Context

`memory_status` is annotated `readOnlyHint: true`, but it opens the database through the same
initialization as every other tool. That creates the repository directory and `memory.db` when they
do not exist, switches the journal to WAL, creates `memories_vec`, runs the schema 2 to 3 migration
and, for a database without the unique active-hash index, archives duplicate rows. `memory_prune`
with `dry_run: true` goes through the same path. An inspection call can therefore change a database.

## Decision

1. The SQLite adapter gets a `readOnly` open mode.
   - It never creates the directory or the file, never runs DDL, never migrates, never sets a
     journal mode, and never loads the `sqlite-vec` extension.
   - `sqliteVecEnabled` in the status output is reported from whether the extension file can be
     found, because the extension is not loaded.
   - The embedding index status is computed from `sqlite_master` (the `memories_vec` definition) and
     `rex_meta`, so no virtual table is queried. A version 2 database has no `rex_meta`; the model
     is then the legacy model and the dimension is that of the `memories_vec` definition, which is
     what the migration would record.
   - Any write attempt fails with a read-only error.
2. `memory_status` and `memory_prune` with `dry_run: true` use that mode. Each call opens a
   short-lived connection and closes it. It is not kept in the pool, so it does not take one of the
   `REX_MAX_ACTIVE_REPOS` slots and does not change the connection generation that the query cache
   is keyed on.
3. No database file: both tools report `not_initialized` and create nothing.
4. Schema version 2 database: nothing is migrated. `memory_status` reports `schemaVersion` and
   `migrationPending`. Those two fields are only present when a migration is pending, so the output
   for a current database keeps its shape.
5. WAL side files. SQLite cannot read a WAL-mode database through a normal read-only connection
   without a `-shm` file, and creates `-shm` and `-wal` when they are missing. To avoid that:
   - If `memory.db-wal` or `memory.db-shm` exists, some process has the database open or left the
     files behind. The adapter uses a normal read-only connection, which reads the WAL and creates
     no new file.
   - If neither exists, no process has the database open, so the adapter opens it with the SQLite
     `immutable=1` URI parameter. SQLite then does no locking and creates no side file.
   - With a live writer, `memory.db` and `memory.db-wal` are never changed by the reader. The
     content of `memory.db-shm` can change, because every reader of a WAL database updates its
     read marks in that shared-memory file. It holds no data and is rebuilt when needed.
   - Residual risk: a writer that starts between the existence check and the end of the read. The
     read may then return stale or inconsistent counts for that call. The file is never written by
     the reader, so no data is at risk.
6. Annotations (task 1.9). `memory_prune` keeps `readOnlyHint: false`, because `dry_run: false`
   writes. Its description says that `dry_run: true` does not write. `memory_status` keeps
   `readOnlyHint: true`, which is now true. `memory_retrieve` was first left unchanged even though
   it increments `access_count`. The User then decided to set `readOnlyHint: false` for it, so every
   annotation now matches tested behavior. `idempotentHint` for `memory_retrieve` was initially `true`.

### Amendment (v0.4.1)

`memory_retrieve` changes from `idempotentHint: true` to `idempotentHint: false`.
Each uncached retrieval increments `access_count` on returned memories. A hot-cache hit
skips that write, so repeated calls can have different effects.

## Consequences

- Calling `memory_status` on a legacy database no longer migrates it. The migration still happens on
  the first store, retrieve, resolve, or non-dry-run prune.
- `memory_status` no longer calls `HotMemoryCache.syncDataVersion`. Retrieval does that itself.
- A dry run reports what a real prune would archive. One difference is possible for a version 2
  database that contains duplicate active rows: opening it for writing migrates and merges them
  first, so the real prune would then report fewer duplicates than the dry run.
