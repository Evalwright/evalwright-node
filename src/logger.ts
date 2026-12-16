/** Severity of a log line, plus `silent` to turn the logger off entirely. */
export type LogLevel = "debug" | "info" | "warn" | "error" | "silent";

/** The SDK uses only debug and warn. Loggers with additional levels are also accepted. */
export interface Logger {
  /** Detailed diagnostics for troubleshooting. */
  debug(message: string, ...args: unknown[]): void;
  /** Optional for compatibility with general-purpose loggers. */
  info?(message: string, ...args: unknown[]): void;
  /** Recoverable failures and degraded service. */
  warn(message: string, ...args: unknown[]): void;
  /** Optional for compatibility with general-purpose loggers. */
  error?(message: string, ...args: unknown[]): void;
}

/** How the SDK should log. Every field is optional. */
export interface LoggingOptions {
  /** Lines below this are dropped. Defaults to `"warn"`. */
  level?: LogLevel;
  /** Prepended to every message. Defaults to `"[Evalwright]"`. */
  prefix?: string;
  /** Where lines go. Defaults to the global `console`. */
  logger?: Logger;
}

const RANK: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
  silent: 4,
};

const DEFAULT_LEVEL: LogLevel = "warn";
const DEFAULT_PREFIX = "[Evalwright]";

export const createLogger = (options: LoggingOptions = {}): Logger => {
  const threshold = RANK[options.level ?? DEFAULT_LEVEL];
  const prefix = options.prefix ?? DEFAULT_PREFIX;
  const sink = options.logger;

  const write =
    (level: "debug" | "warn") =>
    (message: string, ...args: unknown[]): void => {
      if (RANK[level] < threshold) return;
      try {
        const line = `${prefix} ${message}`;
        if (sink) sink[level](line, ...args);
        else console[level](line, ...args);
      } catch {
        // A failing log transport must never interrupt prompt resolution.
      }
    };

  return {
    debug: write("debug"),
    warn: write("warn"),
  };
};
