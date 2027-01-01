import { RexError } from "./trust.js";

// Literal credential formats only. Never include matched text or user-provided
// JSON keys in diagnostics.
const patterns: readonly [string, RegExp][] = [
  ["PEM", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["AWS", /AKIA[0-9A-Z]{16}/],
  ["GitHub", /(?:gh[pous]_|github_pat_)[A-Za-z0-9_]{20,}/],
  ["Anthropic", /sk-ant-[A-Za-z0-9_-]{20,}/],
  ["OpenAI", /\bsk-[A-Za-z0-9_-]{24,}/],
  ["Slack", /xox[baprs]-[A-Za-z0-9-]{20,}/],
  ["Stripe", /[sr]k_live_[A-Za-z0-9]{16,}/],
  ["Google", /AIza[0-9A-Za-z_-]{35}/],
  ["URI", /(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^/\s:@]+:[^/\s@]+@/i],
  ["Bearer", /Authorization:\s*Bearer\s+[A-Za-z0-9._-]{20,}/i],
];

export function checkSecret(field: string, value: unknown): void {
  for (const text of Array.isArray(value) ? value : [value]) {
    if (typeof text !== "string") continue;
    for (const [category, pattern] of patterns) {
      if (pattern.test(text)) {
        throw new RexError("SECRET_DETECTED", category + " credential in " + field + ".");
      }
    }
  }
}
