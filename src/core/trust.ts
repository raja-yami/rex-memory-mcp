import { AUTHORITY_RANK, type MemoryInputEntry, type SourceAuthority } from "../types/memory.js";

export type RexErrorCode =
  | "SECRET_DETECTED"
  | "AUTHORITY_EXCEEDS_LIMIT"
  | "PROJECT_PATH_NOT_ALLOWED"
  | "REPO_ID_MISMATCH"
  | "CONFIRMATION_REQUIRED"
  | "PRE_MIGRATION_BACKUP_FAILED"
  | "PRE_REPLACE_BACKUP_FAILED";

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

/**
 * A merge creates a new entry, and that entry cannot carry more authority than `maxAuthority`.
 * When a source memory was stored with a higher authority (before the limit was set), the merge
 * is refused instead of silently replacing it with a weaker entry. `undefined` means no limit.
 */
export function assertMergeSourcesWithinLimit(
  sources: readonly { id: string; sourceAuthority: SourceAuthority }[],
  maxAuthority: SourceAuthority | undefined
): void {
  if (!maxAuthority) return;
  const above = sources.filter((s) => AUTHORITY_RANK[s.sourceAuthority] > AUTHORITY_RANK[maxAuthority]);
  const first = above[0];
  if (!first) return;
  const others = above.length > 1 ? ` ${above.length - 1} more memories in this merge are also above it.` : "";
  throw new RexError(
    "AUTHORITY_EXCEEDS_LIMIT",
    `memory '${first.id}' has source_authority '${first.sourceAuthority}', which is above the limit '${maxAuthority}' ` +
      `set by REX_MAX_AUTHORITY.${others} A merge creates a new entry that cannot carry that authority. ` +
      `Nothing was merged. Use resolution 'keep_winner' or 'invalidate_all' instead, ` +
      `or ask the operator to change REX_MAX_AUTHORITY.`
  );
}
