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

export interface TokenBudgetPackResult<T> {
  packed: T[];
  tokensUsed: number;
  omittedCount: number;
}

/**
 * Greedily packs pre-ranked items into `maxTokens`, accounting for per-item metadata overhead.
 * Strictly guarantees `tokensUsed <= maxTokens`.
 */
export function packWithinTokenBudget<T>(
  rankedItems: readonly T[],
  maxTokens: number,
  getItemTokenCost: (item: T) => number,
  envelopeOverheadTokens = 24
): TokenBudgetPackResult<T> {
  const effectiveBudget = Math.max(0, maxTokens);
  let tokensUsed = Math.min(envelopeOverheadTokens, effectiveBudget);
  const packed: T[] = [];
  let omittedCount = 0;

  for (const item of rankedItems) {
    const cost = Math.max(1, getItemTokenCost(item));
    if (tokensUsed + cost <= effectiveBudget) {
      packed.push(item);
      tokensUsed += cost;
    } else {
      omittedCount++;
    }
  }

  return {
    packed,
    tokensUsed,
    omittedCount,
  };
}
