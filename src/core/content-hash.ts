import crypto from "node:crypto";
import type { MemoryTier } from "../types/memory.js";

export function memoryContentHash(tier: MemoryTier, content: string): string {
  return crypto.createHash("sha256").update(`${tier}::${content.toLowerCase()}`, "utf8").digest("hex");
}
