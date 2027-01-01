import type { ExtractedLinkProvenance, LinkProvenance } from "../types/memory.js";
import { normalizeRelativeFilePath } from "./repo-resolver.js";

export interface ExtractedCodeEntities {
  filePaths: string[];
  symbols: string[];
  errorCodes: string[];
  provenance: ExtractedLinkProvenance;
}

type ActiveProvenance = Exclude<LinkProvenance, "unknown">;

const PROVENANCE_RANK: Record<ActiveProvenance, number> = {
  explicit: 3,
  extracted: 2,
  heuristic: 1,
};

const FILE_PATH_REGEX =
  /(?:^|[\s`' "(])((?:[a-zA-Z0-9._-]+\/)+[a-zA-Z0-9._-]+\.[a-zA-Z0-9]{1,8}|[a-zA-Z0-9._-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|py|go|rs|java|kt|cs|cpp|c|h|sql|md|yml|yaml|toml|sh|ps1))(?=$|[\s`'",.:;)\]])/g;

const BACKTICK_SYMBOL_REGEX = /`([A-Za-z_$][A-Za-z0-9_$.:#-]{2,80})(?:\(\))?`/g;

const CAMEL_OR_PASCAL_REGEX =
  /\b([A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)+|[a-z][a-z0-9]+(?:[A-Z][a-z0-9]+)+)\b/g;

const ERROR_CODE_REGEX =
  /\b(ERR_[A-Z0-9_]{2,40}|SQLITE_[A-Z0-9_]{2,30}|E(?:ACCES|ADDRINUSE|CONNREFUSED|CONNRESET|EXIST|NOENT|PERM|PIPE|TIMEDOUT)|TS\d{4,5})\b/g;

const WEB_TLD_REGEX =
  /\.(?:com|org|net|io|dev|ai|app|edu|gov|co|uk|de|fr|jp|cloud|tech|xyz)$/i;

const FILE_EXT_SYMBOL_REGEX =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|json|py|go|rs|java|kt|cs|cpp|c|h|sql|md|yml|yaml|toml|sh|ps1|db|lock)$/i;

// Ecosystem/platform proper nouns suppressed from unbackticked heuristic prose extraction only
// (never blocks explicit symbols or backticked code references).
const STOP_SYMBOLS = new Set([
  "JavaScript",
  "TypeScript",
  "PowerShell",
  "PostgreSQL",
  "SQLite",
  "MongoDB",
  "MariaDB",
  "DynamoDB",
  "IndexedDB",
  "DuckDB",
  "ClickHouse",
  "GitHub",
  "GitLab",
  "BitBucket",
  "MacOS",
  "YouTube",
  "LinkedIn",
  "StackOverflow",
  "WordPress",
  "LangChain",
  "LlamaIndex",
  "DevOps",
  "MLOps",
  "GitOps",
  "WebSocket",
  "WebSockets",
  "WebAssembly",
  "WebRTC",
  "OpenAI",
  "ChatGPT",
  "DeepMind",
  "HuggingFace",
  "CircleCI",
  "TravisCI",
  "GraphQL",
  "FastAPI",
  "RabbitMQ",
  "ZeroMQ",
  "BullMQ",
  "CloudFlare",
  "TailwindCSS",
  "NextJS",
  "NestJS",
  "NodeJS",
  "ReactJS",
  "VueJS",
  "TensorFlow",
  "PyTorch",
  "NumPy",
  "SciPy",
  "WordPiece",
  "SentencePiece",
  "TreeSitter",
  "ProtoBuf",
  "DataDog",
  "NewRelic",
  "PagerDuty",
]);

const STOP_SYMBOLS_LOWER = new Set([...STOP_SYMBOLS].map((s) => s.toLowerCase()));

// Generic prose compounds suppressed only from unbackticked heuristic extraction.
const HEURISTIC_PROSE_STOP_SYMBOLS_LOWER = new Set(
  [
    "readOnly",
    "dryRun",
    "filePath",
    "filePaths",
    "fileName",
    "fileNames",
    "dirName",
    "pathName",
    "camelCase",
    "PascalCase",
    "snakeCase",
    "kebabCase",
    "lowerCase",
    "upperCase",
    "mixedCase",
    "codeBase",
    "workSpace",
    "dataBase",
    "fileSystem",
    "timeOut",
    "backFill",
    "fallBack",
    "rollBack",
    "checkSum",
  ].map((s) => s.toLowerCase())
);

function isDomainLikePath(candidate: string): boolean {
  if (/^(?:https?:|\d+\.\d+)/i.test(candidate)) return true;
  const slashIdx = candidate.indexOf("/");
  if (slashIdx > 0) {
    const firstSegment = candidate.slice(0, slashIdx);
    if (firstSegment.includes(".") && WEB_TLD_REGEX.test(firstSegment)) return true;
  } else {
    const parts = candidate.split(".");
    if (parts.length >= 3 && WEB_TLD_REGEX.test(candidate)) return true;
  }
  return false;
}

function recordEntry(
  canonical: Map<string, string>,
  provMap: Record<string, ActiveProvenance>,
  rawValue: string,
  prov: ActiveProvenance,
  limit: number
): void {
  const lower = rawValue.toLowerCase();
  const existingProv = provMap[lower];
  if (existingProv) {
    if (PROVENANCE_RANK[prov] > PROVENANCE_RANK[existingProv]) {
      canonical.set(lower, rawValue);
      provMap[lower] = prov;
    }
    return;
  }
  if (canonical.size < limit) {
    canonical.set(lower, rawValue);
    provMap[lower] = prov;
  }
}

/**
 * Lightweight heuristic code entity extractor (0 native AST / compiler overhead).
 * Supplements structured `file_paths` and `symbols` passed by the host AI agent,
 * tagging each link with provenance (`explicit > extracted > heuristic`).
 */
export function extractCodeEntities(
  content: string,
  explicitFiles: readonly string[] = [],
  explicitSymbols: readonly string[] = [],
  canonicalRoot?: string
): ExtractedCodeEntities {
  const files = new Map<string, string>();
  const symbols = new Map<string, string>();
  const errorCodes = new Map<string, string>();
  const provenance: ExtractedLinkProvenance = {
    files: {},
    symbols: {},
    errorCodes: {},
  };

  // Link checks need exact spelling even when both paths share a graph node.
  const exactFiles = new Set<string>();
  for (const f of explicitFiles) {
    const norm = normalizeRelativeFilePath(f, canonicalRoot);
    if (!norm) continue;
    exactFiles.add(norm);
    recordEntry(files, provenance.files, norm, "explicit", Number.POSITIVE_INFINITY);
  }

  for (const s of explicitSymbols) {
    const trimmed = s.trim();
    if (trimmed) recordEntry(symbols, provenance.symbols, trimmed, "explicit", Number.POSITIVE_INFINITY);
  }

  let match: RegExpExecArray | null;

  FILE_PATH_REGEX.lastIndex = 0;
  while ((match = FILE_PATH_REGEX.exec(content)) !== null) {
    const candidate = match[1];
    if (!candidate || isDomainLikePath(candidate)) continue;
    const norm = normalizeRelativeFilePath(candidate, canonicalRoot);
    if (norm) {
      recordEntry(files, provenance.files, norm, "extracted", 25);
    }
  }

  ERROR_CODE_REGEX.lastIndex = 0;
  while ((match = ERROR_CODE_REGEX.exec(content)) !== null) {
    const err = match[1];
    if (!err) continue;
    recordEntry(errorCodes, provenance.errorCodes, err, "extracted", 15);
    recordEntry(symbols, provenance.symbols, err, "extracted", 25);
  }

  BACKTICK_SYMBOL_REGEX.lastIndex = 0;
  while ((match = BACKTICK_SYMBOL_REGEX.exec(content)) !== null) {
    const sym = match[1];
    if (!sym || sym.includes("/") || FILE_EXT_SYMBOL_REGEX.test(sym)) continue;
    // Backticks mark deliberate code references, so ecosystem names (`GraphQL`, `SQLite`) are kept.
    recordEntry(symbols, provenance.symbols, sym, "extracted", 25);
  }

  CAMEL_OR_PASCAL_REGEX.lastIndex = 0;
  while ((match = CAMEL_OR_PASCAL_REGEX.exec(content)) !== null) {
    const sym = match[1];
    if (!sym) continue;
    const lower = sym.toLowerCase();
    if (!STOP_SYMBOLS_LOWER.has(lower) && !HEURISTIC_PROSE_STOP_SYMBOLS_LOWER.has(lower)) {
      recordEntry(symbols, provenance.symbols, sym, "heuristic", 25);
    }
  }

  return {
    filePaths: [...new Set([...exactFiles, ...files.values()])],
    symbols: [...symbols.values()],
    errorCodes: [...errorCodes.values()],
    provenance,
  };
}
