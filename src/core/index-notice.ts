import type { EmbeddingIndexStatus } from "../storage/interfaces.js";

const WAYS_OUT =
  "Keyword search still works. Run `rex-memory-mcp --reindex`, or restore the previous REX_EMBEDDING_MODEL and REX_EMBEDDING_DIMS.";

const SHORT_NOTICE = "Vector search is off (embedding index mismatch). Run `rex-memory-mcp --reindex`.";

/**
 * Notice texts for an embedding index that does not match the configuration, longest first.
 * Empty when the index is `ok`, so callers add no `notice` key and the output stays unchanged.
 * `memory_retrieve` falls back to the short text when the full one does not fit in `max_tokens`.
 */
export function indexNoticeCandidates(status: EmbeddingIndexStatus): string[] {
  switch (status) {
    case "mismatch_dims":
      return [`Vector search is off: configured embedding dimensions do not match the index. ${WAYS_OUT}`, SHORT_NOTICE];
    case "mismatch_model":
      return [`Vector search is off: configured embedding model does not match the index. ${WAYS_OUT}`, SHORT_NOTICE];
    default:
      return [];
  }
}

/** The full notice for `memory_status`, or undefined when the index is `ok`. */
export function indexNotice(status: EmbeddingIndexStatus): string | undefined {
  return indexNoticeCandidates(status)[0];
}
