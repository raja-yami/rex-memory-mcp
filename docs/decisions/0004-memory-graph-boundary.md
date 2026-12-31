# ADR 0004: Memory Graph Boundary (Rex Does Not Become a Code Graph)

Status: accepted (task 2.0, Phase 2). Decided by the User.

Date: 2026-12-31

Basis: Graphify v0.9.139 (`v8` branch) compared against Rex post-v0.2.0 (commit `e89f2fc`; tag `v0.2.0` is at `8b19bee`)

## Context

Rex Memory MCP stores project memory for coding agents: design decisions, conventions, bug fixes, and working plans. Code-graph tools such as Graphify map code structure from ASTs (functions, classes, `imports`, and `calls` relationships). The two solve different problems, and Rex does not need to become the latter to be useful.

Graphify builds its code graph with local tree-sitter AST parsing. Each edge carries an `EXTRACTED`, `INFERRED`, or `AMBIGUOUS` provenance label, and edges are drawn only when a name resolves to exactly one declaration (`docs.graphify.com`, pages *Edges and provenance* and *How code dependencies are found*). Its core package ships 26 tree-sitter packages (PyPI metadata for `graphifyy`). Its hosted memory product (facts anchored to code entities, "code changed since stored" markers) requires an account and server, so it is not a pattern Rex can adopt locally.

State of the Rex codebase at `e89f2fc`:

1. **Links carry no provenance.** Explicit fields sent by the agent (`src/core/code-extractor.ts:45-55`) and regex matches (`:57-94`) are merged into the same set and written identically (`src/storage/sqlite/sqlite-adapter.ts:387-402`). `memory_entities.relation_type` records `MODIFIES_FILE` even for files that are only mentioned, and `MENTIONS_SYMBOL` for symbols, error codes, and topics alike (`:389,393,397,401`).
2. **Symbol extraction is noisy.** `CAMEL_OR_PASCAL_REGEX` (`code-extractor.ts:14-15`) has only eight stop words (`:20-29`) and a 25-symbol cap (`:74,82,91`). On three sample sentences (not production data), `LangChain`, `DevOps`, and `WebSocket` were captured as symbols while `OpenAI` and `CircleCI` were missed.
3. **File links are never verified.** `normalizeRelativeFilePath` is purely lexical (`src/core/repo-resolver.ts:229-243`). Nothing in `src/` checks whether linked files still exist. Memories pointing to deleted or moved files stay active and keep receiving a score boost. `fs` calls in the resolver only detect project roots and git remotes (`:259-326`), and `src/` has no `child_process` calls.
4. **`memory_edges` is write-only.** The only SQL touching the table is `INSERT` (`sqlite-adapter.ts:1290`), used for `SUPERSEDES` (`:412,690`) and `CONFLICTS_WITH` (`:422`). `MODIFIES_FILE`, `MENTIONS_SYMBOL`, and `CONSOLIDATED_FROM` appear in the CHECK constraint (`src/storage/sqlite/schema.ts:117`) but are never inserted, and `src/pipeline/stage6-retrieve.ts` never queries the table.
5. **Graph expansion is single-hop from the query side only.** `stage6-retrieve.ts:92-103` calls `findMemoriesByEntities` (`sqlite-adapter.ts:591-626`: up to 40 names, `LIMIT 50`, ordered by `updated_at DESC`), awarding a flat `+0.08` bonus (`stage6-retrieve.ts:194`).
6. **Entity names are lowercased.** File, symbol, error code, and topic names are lowercased on write (`sqlite-adapter.ts:388,392,396,400`) and lookup (`:598-603`). Entity IDs are hashes of those lowercased names (`:1248-1271`).
7. **`validity_score` is static.** It is assigned once from authority (`src/pipeline/stage2-classify.ts:15,34`) and only read during retrieval (`stage6-retrieve.ts:211`).

Without an explicit design boundary, borrowing ideas from code-graph tools risks pulling heavy AST parsers and runtime dependencies into Rex while its core memory functions are still maturing.

## Decision

Rex positions itself as a **Memory Graph**, not a **Code Graph**. This is not merely a refusal to copy Graphify; it concentrates engineering effort on making Rex's own memory functions strong and measurable: recall accuracy, clear provenance, link health, stale-memory avoidance, and ergonomics for coding agents.

### Direction

1. **Core memory functions must work and be measured.** Priority goes to recall quality, link provenance, link health, and stale-memory handling rather than expanding into code-structure analysis.
2. **Source code and code-graph tools remain the source of truth for code structure.** Rex does not create function or class nodes, does not emit `calls` or `imports` edges, and does not add heavy AST parsers (such as tree-sitter), heavy community-detection algorithms (Leiden or Louvain), or multimodal ingestion.
3. **Rex's graph consists of provenance-tagged entity links and memory-to-memory edges.** Links to `file`, `symbol`, `error_code`, and `topic` entities are pointers that may go stale, and their origin must be distinguished: `explicit` (sent by the agent), `extracted` (strict regex), or `heuristic`. Scoring weight changes and the schema migration for provenance (v3 to v4) wait for benchmark evidence from `bench/` and pre-migration automatic backups.

### Concrete decisions

4. **Stale file-link detection (`check_links`).** Exposed in two places: an opt-in `check_links` parameter on `memory_status` (off by default, keeping the read-only path fast and normal output unchanged) and a summary section in the CLI `--report` (`MEMORY_REPORT.md`). Checks walk path segments under `canonicalRoot` via `fs.lstatSync` (caching intermediate ancestor directories) without following symlinks or directory junctions, require paths to remain lexically contained under the root, and cap inspections at 500 unique file paths per call with total `fs.lstatSync` calls (including bounded ancestor directory checks) capped at `4x` the unique-path limit (up to 2,000 calls by default) to bound latency on large repositories. If either cap is reached before all unique paths are inspected, output in both `memory_status` and `--report` must mark the check as **partial** (`truncated: true` and `uncheckedCount`) so a partial scan is never mistaken for a full clean report. Results are advisory only; Rex never deletes or archives memories automatically.
5. **Markdown export.** The primary Markdown export format is a **single compact file** readable by both humans and agents, alongside JSONL. One-file-per-memory export is recorded as a future alternative if needed.
6. **No `child_process` git calls before v1.0.** Link checks and diagnostics remain strictly filesystem (`fs`) and local SQLite based. Commit references, if desired, use lightweight tags or text conventions.
7. **Entity lowercasing is kept for now.** Keeping lowercased entity names preserves existing entity ID hashes and compatibility. `check_links` must read original-case paths from `file_paths_json`, not lowercased entity names. Case-sensitive normalization for Linux and macOS will be evaluated together with the v3-to-v4 schema migration once benchmark data exists, and at least one case-collision test case must be added before finalizing whether to keep or change lowercased normalization in that migration.
8. **Retrieval graph traversal is capped at 2 hops.** Traversal in `memory_retrieve` uses `WITH RECURSIVE` with bounded depth (max 2), bounded fan-out, and hub-entity suppression. It is only enabled in production if `bench/` proves higher `recall@5` or `MRR` without latency or response-size regressions. Evaluating 2-hop traversal requires adding latency measurements (`avg`/`p95` ms) to `bench/` and expanding the `two_hop` query set (currently only 3 queries in `test`) before enabling the feature on the production path.
9. **Diagnostic reports (`--report`) are local, read-only, deterministic, and LLM-free.** Output is built from local SQLite aggregations over the read-only path (ADR 0002) and printed to stdout without writing to disk; operators redirect output to a file if desired.
10. **Interoperability without runtime coupling.** Coexistence with code-graph tools is handled via agent-rule guides (`docs/agents/`, planned) and exported files. Reading external graph artifacts (such as `graphify-out/graph.json`) is deferred until post-1.0; if ever added, it must be opt-in, size-bounded, restricted to roots passing `REX_ALLOWED_ROOTS`, and treated as untrusted data.
11. **Runtime and security boundaries remain in force.** No feature may require networking, multi-user servers, a local LLM, or external APIs. `docs/TRUST-MODEL.md`, ADR 0002 (read-only path), and ADR 0003 continue to apply, and all new options remain off by default.

## Alternatives considered

- **Embedding tree-sitter AST parsers in Rex.** Rejected. It adds heavy native dependencies and answers structural questions outside Rex's scope.
- **Reading `graph.json` now.** Deferred. Files can be large (conflicting with low-RAM goals), fields vary across releases, and labels enter agent context as untrusted external data.
- **Tightening the regex extractor in place without provenance.** Rejected for now. Without origin labels, regex changes cannot be separated from agent-supplied links or proven to help recall.

## Consequences

- Rex avoids cross-language parser build and runtime overhead and stays lightweight on Windows, Linux, and macOS across Node 22, 24, and 26.
- Engineering effort directly improves memory quality: lower symbol noise, visible stale links, active use of `memory_edges`, and deterministic diagnostic reporting.
- Rex does not answer pure code-structure questions (such as "which functions call X"). Users and agents pair Rex with code-graph tools or regular code search for those queries.
- This decision changes no code, schema, or MCP contract by itself; follow-up tasks are tracked and approved separately.

## Revisit criteria

This decision should be revisited if:

- `bench/` evidence shows that bounded 2-hop memory traversal is insufficient and deeper traversal or AST-level code-structure signals are needed to meaningfully improve retrieval, or
- concrete user demand emerges for opt-in ingestion of `graphify-out/graph.json` or `git`-backed commit anchors.
