import type { RetrievalResult, RetrievedMemoryItem } from "../types/memory.js";

/**
 * Zero-dependency, deterministic code-aware token estimator and strict budget packer.
 *
 * Avoids loading a ~5MB tiktoken WASM binary on low-RAM machines while maintaining
 * conservative accuracy (+5% safety margin) across mixed English prose and source code.
 */

export function estimateTokens(text: string): number {
  if (!text) return 0;
  const trimmed = text.trim();
  if (trimmed.length === 0) return 0;

  let punctuationAndSymbols = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    const isAlphaNumOrSpace =
      code === 32 ||
      (code >= 48 && code <= 57) ||
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122);
    if (!isAlphaNumOrSpace) {
      punctuationAndSymbols++;
    }
  }

  // Prose averages ~4.0 chars/token; symbol-heavy code averages ~2.8-3.2 chars/token.
  const symbolRatio = punctuationAndSymbols / trimmed.length;
  const charsPerToken = symbolRatio > 0.18 ? 3.0 : symbolRatio > 0.08 ? 3.4 : 3.85;

  // Apply 5% upward safety margin so we never overshoot the caller's max_tokens budget.
  return Math.max(1, Math.ceil((trimmed.length / charsPerToken) * 1.05));
}

// Serialize the same envelope as the MCP text payload. Reserve for both values
// of cacheHit: changing one character can cross an estimator density threshold.
function responseCost(result: RetrievalResult): number {
  let tokensUsed = 0;
  for (;;) {
    const payload = { ...result, tokensUsed };
    const cost = Math.max(
      estimateTokens(JSON.stringify(payload)),
      estimateTokens(JSON.stringify({ ...payload, cacheHit: true }))
    );
    if (cost <= tokensUsed) return tokensUsed;
    // Only the decimal width of tokensUsed affects the next estimate.
    tokensUsed = cost;
  }
}

function fullResponseCost(
  rankedItems: readonly RetrievedMemoryItem[],
  base: Pick<RetrievalResult, "repoId" | "maxTokens" | "retrievalMode">,
  fullNotice: string | undefined
): number {
  let needed = base.maxTokens;
  for (;;) {
    const payload: RetrievalResult = {
      ...base,
      maxTokens: needed,
      ...(fullNotice === undefined ? {} : { notice: fullNotice }),
      tokensUsed: needed,
      omittedCount: 0,
      cacheHit: false,
      items: [...rankedItems],
    };
    const cost = Math.max(
      estimateTokens(JSON.stringify(payload)),
      estimateTokens(JSON.stringify({ ...payload, cacheHit: true }))
    );
    if (cost <= needed) return cost;
    needed = cost;
  }
}

function packAttempt(
  rankedItems: readonly RetrievedMemoryItem[],
  base: Pick<RetrievalResult, "repoId" | "maxTokens" | "retrievalMode">,
  notices: readonly string[],
  tokensIfAll?: number
): RetrievalResult | null {
  // Notices and optional tokensIfAll belong to the envelope, so they are reserved before any item.
  // A notice that does not fit is skipped instead of failing a retrieval that worked before.
  let result!: RetrievalResult;
  for (const notice of [...notices, undefined]) {
    result = {
      ...base,
      ...(notice === undefined ? {} : { notice }),
      tokensUsed: 0,
      omittedCount: rankedItems.length,
      ...(tokensIfAll === undefined ? {} : { tokensIfAll }),
      cacheHit: false,
      items: [],
    };
    result.tokensUsed = responseCost(result);
    if (result.tokensUsed <= result.maxTokens) break;
  }
  if (result.tokensUsed > result.maxTokens) return null;

  for (const item of rankedItems) {
    // Keep content, identity and conflict warnings intact. Trim metadata first.
    const maxLength = Math.max(item.filePaths.length, item.symbols.length);
    for (const limit of new Set([maxLength, 4, 1, 0])) {
      if (limit > maxLength) continue;
      const candidate = limit === maxLength ? item : {
        ...item,
        filePaths: item.filePaths.slice(0, limit),
        symbols: item.symbols.slice(0, limit),
      };
      result.items.push(candidate);
      result.omittedCount--;
      const cost = responseCost(result);
      if (cost <= result.maxTokens) {
        result.tokensUsed = cost;
        break;
      }
      result.items.pop();
      result.omittedCount++;
    }
  }
  return result;
}

export function packWithinTokenBudget(
  rankedItems: readonly RetrievedMemoryItem[],
  envelope: Pick<RetrievalResult, "repoId" | "maxTokens" | "retrievalMode"> & {
    /** Notice texts to try in order. The first one that fits the budget with the envelope is used. */
    notices?: readonly string[];
  }
): RetrievalResult {
  const { notices = [], ...base } = envelope;
  const initial = packAttempt(rankedItems, base, notices);
  if (!initial) throw new Error("Budget too small for response envelope");
  if (initial.omittedCount === 0) return initial;

  const tokensIfAll = fullResponseCost(rankedItems, base, notices[0]);
  return packAttempt(rankedItems, base, notices, tokensIfAll) ?? initial;
}
