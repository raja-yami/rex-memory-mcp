import type { EmbeddingIndexStatus } from "../storage/interfaces.js";

const REBUILD = "Run `rex-memory-mcp --reindex --project \"PROJECT_ROOT\"` with the active repository's absolute root in place of PROJECT_ROOT.";

const WAYS_OUT =
  `Keyword search still works. ${REBUILD} Or restore the previous REX_EMBEDDING_PROFILE, REX_EMBEDDING_MODEL and REX_EMBEDDING_DIMS.`;

const SHORT_NOTICE = "Vector search is off (embedding index mismatch). From the repo root run `rex-memory-mcp --reindex --project .`.";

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

const OFFLINE_NOTICE = "REX_OFFLINE_ONLY: local ONNX model cache missing or unusable. BM25 only. Run --warmup online with offline mode off, or prepare the local cache.";
const SHORT_OFFLINE_NOTICE = "BM25 only: ONNX cache unavailable. Run --warmup online (offline mode off) or prepare the local cache.";

export function embeddingNoticeCandidates(status: EmbeddingIndexStatus, offlineLoadFailed = false): string[] {
  const mismatch = indexNoticeCandidates(status);
  if (!offlineLoadFailed) return mismatch;
  const [full, short] = mismatch;
  return full
    ? [OFFLINE_NOTICE + " " + full, SHORT_OFFLINE_NOTICE + " " + short, ...mismatch]
    : [OFFLINE_NOTICE, SHORT_OFFLINE_NOTICE];
}
