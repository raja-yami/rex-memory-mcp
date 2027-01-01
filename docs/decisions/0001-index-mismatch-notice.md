# ADR 0001: `notice` field when the vector index does not match the configuration

Status: accepted (task 1.13, Phase 1B PR A)

## Context

Since Phase 1A, a mismatch between the configured embedding model or dimensions and the stored
vector index turns vector search off. Retrieval keeps working through BM25, but the only signal is
one log line on stderr and `embeddingEngine.indexStatus` in `memory_status`. An agent that only
calls `memory_retrieve` never sees it.

## Decision

- `memory_retrieve` and `memory_status` get an optional string field `notice`.
- Show a notice for an index mismatch or a failed ONNX load in strict offline mode.
  An offline failure clears when the model loads successfully.
- For a mismatch, use `rex-memory-mcp --reindex --project "PROJECT_ROOT"` with the active
  repository root, or restore the previous profile, model and dimensions. For an offline
  failure, prepare the local cache or run `--warmup` online with offline mode off.
- In `memory_retrieve`, `notice` is part of the response envelope that the token budget reserves
  before any item is packed. Metadata trimming only touches `filePaths` and `symbols` of items, so
  the notice is never cut.
- `max_tokens` can be as low as 100. If the envelope with the full notice does not fit, a short
  notice is tried, then no notice. Retrieval never starts failing with "Budget too small" because
  of a notice.

## Consequences

- Output contract grows by one optional field. Clients that ignore unknown fields are unaffected.
- A cached retrieval result carries the notice. Reindexing invalidates the repository cache, so the
  notice does not outlive the mismatch inside one process. During an offline load failure,
  bypass cached responses so retrieval can retry the model load and report the current state.
