/**
 * Stderr-only logger and stdout guard for MCP stdio transport safety.
 *
 * CRITICAL: MCP stdio uses stdout exclusively for JSON-RPC frames.
 * Any stray console.log from third-party libraries (e.g. ONNX / Transformers.js)
 * would corrupt the JSON-RPC stream unless redirected to stderr.
 */

export type LogLevel = "debug" | "info" | "warn" | "error" | "silent";

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 99,
};

let currentLevel: LogLevel = parseLogLevel(process.env.REX_LOG_LEVEL);
let guardInstalled = false;

function parseLogLevel(raw?: string): LogLevel {
  const normalized = raw?.trim().toLowerCase();
  if (
    normalized === "debug" ||
    normalized === "info" ||
    normalized === "warn" ||
    normalized === "error" ||
    normalized === "silent"
  ) {
    return normalized;
  }
  return "warn";
}

export function setLogLevel(level: LogLevel): void {
  currentLevel = level;
}

function formatArg(arg: unknown): string {
  if (typeof arg === "string") return arg;
  if (arg instanceof Error) {
    return `${arg.name}: ${arg.message}${arg.stack ? `\n${arg.stack}` : ""}`;
  }
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

function writeStderr(level: Exclude<LogLevel, "silent">, message: string, meta?: unknown): void {
  if (LEVEL_PRIORITY[level] < LEVEL_PRIORITY[currentLevel]) {
    return;
  }
  const ts = new Date().toISOString();
  const suffix = meta !== undefined ? ` ${formatArg(meta)}` : "";
  process.stderr.write(`[rex-memory] ${ts} [${level.toUpperCase()}] ${message}${suffix}\n`);
}

export const logger = {
  debug: (msg: string, meta?: unknown) => writeStderr("debug", msg, meta),
  info: (msg: string, meta?: unknown) => writeStderr("info", msg, meta),
  warn: (msg: string, meta?: unknown) => writeStderr("warn", msg, meta),
  error: (msg: string, meta?: unknown) => writeStderr("error", msg, meta),
};

/**
 * Redirects global console methods that normally write to stdout (`log`, `info`, `debug`, `dir`)
 * to `process.stderr.write`. Safe for `@modelcontextprotocol/sdk` because `StdioServerTransport`
 * writes directly to `process.stdout.write`.
 */
export function installStdioGuard(): void {
  if (guardInstalled) return;
  guardInstalled = true;

  const redirectToStderr = (...args: unknown[]): void => {
    const rendered = args.map(formatArg).join(" ");
    process.stderr.write(`[rex-memory:console] ${rendered}\n`);
  };

  console.dir = redirectToStderr;
  console.log = redirectToStderr;
  console.info = redirectToStderr;
  console.debug = redirectToStderr;
  console.warn = redirectToStderr;
}
