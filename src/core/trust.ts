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
