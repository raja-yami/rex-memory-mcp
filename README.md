# Rex Memory MCP (`rex-memory-mcp`)

Rex Memory is a local MCP server that helps coding agents recall project decisions, conventions, and past fixes. It communicates over stdio and stores each repository's memories in a separate SQLite database. No external database or local LLM is required.

## Quick Start

Install Git and Node.js **22.13.0 or newer** with npm. Clone the repository and build the server in Bash or PowerShell 7+. In Windows PowerShell 5.1, run the two commands joined by `&&` on separate lines.

```bash
git clone https://github.com/raja-yami/rex-memory-mcp.git && cd rex-memory-mcp
npm ci
npm run build
```

### Optional model warmup

Warmup downloads and verifies the default quantized ONNX model (about 23 MB) before your first session. If you skip it, keyword search remains available while the model loads in the background. For offline keyword search, skip warmup and set `REX_EMBEDDING_MODE` to `bm25-only`.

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
  technical English query about the task. Include active_files when known.
- For both tools, set project_path to the absolute root of the project
  being worked on. Verify retrieved facts against current code and instructions.
- Before finishing, call memory_store when you have new verified facts or
  decisions worth reusing. Send entries with content and tier. Use working
  for current plans, episodic for bug fixes, semantic for design decisions,
  and procedural for conventions.
- Keep each entry in technical English and under 180 tokens. Reuse the same
  topic_key when revising a decision. Skip duplicates, secrets and personal data.
```

## Storage and search

Rex selects the project from `project_path`, MCP workspace roots, or the server's working directory, in that order. Databases live under `repos/<repo_id>/memory.db` in `REX_MEMORY_DIR`. The shared model cache lives under `models/`.

Search combines BM25, vector similarity, and related files and symbols. SQLite FTS5 uses the `unicode61` tokenizer so individual parts of paths and dotted topic keys are searchable. When an older database opens, Rex automatically rebuilds the legacy search index from existing memories in a transaction and sets `PRAGMA user_version = 2`.

## MCP Tools & Resources

| Tool / Resource | Purpose |
| :--- | :--- |
| `memory_store` | Ingest 1–20 technical English facts across `working`, `episodic`, `semantic`, or `procedural` layers with dedup, `topic_key` auto-supersede, and conflict detection. |
| `memory_retrieve` | Two-stage hybrid search (Vector + FTS5 BM25 + 1-Hop File/Symbol Graph) strictly bounded by `max_tokens` (default `1200`). |
| `memory_resolve_conflict` | Reconcile ambiguous conflicts or merge/invalidate outdated plans with full audit trail. |
| `memory_prune` | Run TTL expiration, content-hash deduplication, pending vector backfill, episodic decay, or `prepare_consolidation` clustering. |
| `memory_status` | Inspect active `repo_id`, SQLite/vec0 health, counts per tier, `lru-cache` hit rate, and ONNX runtime state. |
| `memory://current/overview` | Compact JSON snapshot of active procedural rules, semantic architecture facts, and current working focus. |
| `memory://current/conflicts` | List of active memories flagged with unresolved contradictions. |

---

## Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `REX_MEMORY_DIR` | Windows: `%LOCALAPPDATA%\rex-memory` (fallback `~\AppData\Local\rex-memory`)<br>macOS: `~/Library/Application Support/rex-memory`<br>Linux and other platforms: `$XDG_DATA_HOME/rex-memory` (fallback `~/.local/share/rex-memory`) | Root directory for per-repo databases and shared ONNX cache. |
| `REX_EMBEDDING_MODE` | `onnx` | `onnx` (lazy q8 ONNX + BM25 fallback) or `bm25-only`. |
| `REX_EMBEDDING_MODEL` | `Xenova/all-MiniLM-L6-v2` | HuggingFace ONNX feature-extraction model (change for multilingual if needed). |
| `REX_EMBEDDING_DIMS` | `384` | Vector dimensions matching `REX_EMBEDDING_MODEL`. |
| `REX_EMBEDDING_IDLE_MS` | `300000` | Inactivity timeout (ms) before unloading ONNX pipeline from RAM. |
| `REX_MAX_ACTIVE_REPOS` | `3` | Maximum open repository databases per process. |
| `REX_HOT_CACHE_MAX_ITEMS` | `250` | Maximum entries in the in-memory LRU cache. |
| `REX_SQLITE_CACHE_KIB` | `16000` | SQLite page cache budget in KiB. |
| `REX_AUTO_PRUNE_INTERVAL` | `25` | Write operations per repo before background throttled maintenance runs. |
| `REX_SQLITE_BUSY_TIMEOUT_MS` | `5000` | SQLite `busy_timeout` (ms) for multi-window concurrency. |
| `REX_SHARE_WORKTREES` | `false` | Set `true` to share one `repo_id` across clones/worktrees with identical git origin. |
| `REX_LOG_LEVEL` | `warn` | `debug`, `info`, `warn`, `error`, or `silent` (always emitted to `stderr`). |

## Development & Testing

After `npm ci`, run these checks from the repository root. Build before testing so the tests use the latest compiled code.

```bash
npm run typecheck
npm run build
npm test
```

## License

[MIT](LICENSE).
