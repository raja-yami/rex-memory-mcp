import { AUTHORITY_RANK, type MemoryInputEntry, type SourceAuthority } from "../types/memory.js";

export type RexErrorCode = "AUTHORITY_EXCEEDS_LIMIT" | "PROJECT_PATH_NOT_ALLOWED";

/** Error with a fixed, machine-readable code. The code is also the prefix of the message. */
export class RexError extends Error {
  public readonly code: RexErrorCode;

  constructor(code: RexErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "RexError";
    this.code = code;
  }
}

/** Authority levels from highest to lowest rank. */
export const AUTHORITY_LEVELS: readonly SourceAuthority[] = (
  Object.keys(AUTHORITY_RANK) as SourceAuthority[]
).sort((a, b) => AUTHORITY_RANK[b] - AUTHORITY_RANK[a]);

/**
 * Rejects the whole batch when any entry claims more authority than `maxAuthority`.
 * Runs before anything is resolved, embedded or written. `undefined` means no limit.
 */
export function assertAuthorityWithinLimit(
  entries: readonly Pick<MemoryInputEntry, "sourceAuthority">[],
  maxAuthority: SourceAuthority | undefined
): void {
  if (!maxAuthority) return;
  const offending: Array<{ index: number; value: SourceAuthority }> = [];
  entries.forEach((entry, index) => {
    const value = entry.sourceAuthority ?? "agent_inferred";
    if (AUTHORITY_RANK[value] > AUTHORITY_RANK[maxAuthority]) offending.push({ index, value });
  });
  const first = offending[0];
  if (!first) return;
  const others = offending.length > 1 ? ` ${offending.length - 1} more entries in this batch also exceed it.` : "";
  throw new RexError(
    "AUTHORITY_EXCEEDS_LIMIT",
    `entries[${first.index}].source_authority is '${first.value}', which is above the limit '${maxAuthority}' ` +
      `set by REX_MAX_AUTHORITY.${others} Nothing was stored. ` +
      `Resend the batch with source_authority '${maxAuthority}' or lower, ` +
      `or ask the operator to change REX_MAX_AUTHORITY.`
  );
}

/**
 * The authority an entry created by Rex itself may carry: `wanted`, but never above `maxAuthority`.
 * Used for merge results, whose authority is not sent by the client. `undefined` means no limit.
 */
export function capAuthority(wanted: SourceAuthority, maxAuthority: SourceAuthority | undefined): SourceAuthority {
  if (!maxAuthority) return wanted;
  return AUTHORITY_RANK[wanted] > AUTHORITY_RANK[maxAuthority] ? maxAuthority : wanted;
}
