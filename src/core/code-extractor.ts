import { normalizeRelativeFilePath } from "./repo-resolver.js";

export interface ExtractedCodeEntities {
  filePaths: string[];
  symbols: string[];
  errorCodes: string[];
}

const FILE_PATH_REGEX =
  /(?:^|[\s`' "(])((?:[a-zA-Z0-9._-]+\/)+[a-zA-Z0-9._-]+\.[a-zA-Z0-9]{1,8}|[a-zA-Z0-9._-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|py|go|rs|java|kt|cs|cpp|c|h|sql|md|yml|yaml|toml|sh|ps1))(?=$|[\s`'",.:;)\]])/g;

const BACKTICK_SYMBOL_REGEX = /`([A-Za-z_$][A-Za-z0-9_$.:#-]{2,80})(?:\(\))?`/g;

const CAMEL_OR_PASCAL_REGEX =
  /\b([A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)+|[a-z][a-z0-9]+(?:[A-Z][a-z0-9]+)+)\b/g;

const ERROR_CODE_REGEX =
  /\b(ERR_[A-Z0-9_]{2,40}|SQLITE_[A-Z0-9_]{2,30}|E(?:ACCES|ADDRINUSE|CONNREFUSED|CONNRESET|EXIST|NOENT|PERM|PIPE|TIMEDOUT)|TS\d{4,5})\b/g;

const STOP_SYMBOLS = new Set([
  "JavaScript",
  "TypeScript",
  "PowerShell",
  "PostgreSQL",
  "GitHub",
  "GitLab",
  "MacOS",
  "YouTube",
]);

/**
 * Lightweight heuristic code entity extractor (0 native AST / compiler overhead).
 * Supplements structured `file_paths` and `symbols` passed by the host AI agent.
 */
export function extractCodeEntities(
  content: string,
  explicitFiles: readonly string[] = [],
  explicitSymbols: readonly string[] = [],
  canonicalRoot?: string
): ExtractedCodeEntities {
  const files = new Set<string>();
  const symbols = new Set<string>();
  const errorCodes = new Set<string>();

  for (const f of explicitFiles) {
    const norm = normalizeRelativeFilePath(f, canonicalRoot);
    if (norm) files.add(norm);
  }

  for (const s of explicitSymbols) {
    const trimmed = s.trim();
    if (trimmed) symbols.add(trimmed);
  }

  let match: RegExpExecArray | null;

  FILE_PATH_REGEX.lastIndex = 0;
  while ((match = FILE_PATH_REGEX.exec(content)) !== null) {
    const candidate = match[1];
    if (!candidate) continue;
    // Skip URLs/domains like github.com/foo or v1.2.3
    if (/^(?:https?:|github\.com|npmjs\.com|\d+\.\d+)/i.test(candidate)) continue;
    const norm = normalizeRelativeFilePath(candidate, canonicalRoot);
    if (norm && files.size < 25) {
      files.add(norm);
    }
  }

  ERROR_CODE_REGEX.lastIndex = 0;
  while ((match = ERROR_CODE_REGEX.exec(content)) !== null) {
    const err = match[1];
    if (err && errorCodes.size < 15) {
      errorCodes.add(err);
      if (symbols.size < 25) symbols.add(err);
    }
  }

  BACKTICK_SYMBOL_REGEX.lastIndex = 0;
  while ((match = BACKTICK_SYMBOL_REGEX.exec(content)) !== null) {
    const sym = match[1];
    if (!sym || sym.includes("/")) continue;
    if (!STOP_SYMBOLS.has(sym) && symbols.size < 25) {
      symbols.add(sym);
    }
  }

  CAMEL_OR_PASCAL_REGEX.lastIndex = 0;
  while ((match = CAMEL_OR_PASCAL_REGEX.exec(content)) !== null) {
    const sym = match[1];
    if (!sym) continue;
    if (!STOP_SYMBOLS.has(sym) && symbols.size < 25) {
      symbols.add(sym);
    }
  }

  return {
    filePaths: [...files],
    symbols: [...symbols],
    errorCodes: [...errorCodes],
  };
}
