/** Log levels, lowest first. */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/** Fields of a log line: values are printed as JSON. */
export type LogFields = Record<string, unknown>;

/** Where the proxy writes what it does; {@link jsonLogger} in production. */
export interface ProxyLogger {
  /** Logs a detail (every decision). */
  debug(message: string, fields?: LogFields): void;
  /** Logs an event (start, a refusal). */
  info(message: string, fields?: LogFields): void;
  /** Logs a problem the proxy works around (the server unreachable). */
  warn(message: string, fields?: LogFields): void;
  /** Logs a failure. */
  error(message: string, fields?: LogFields): void;
}

/** Rank of each level, for comparison. */
const RANK: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

/**
 * A logger writing one JSON object per line on standard output, as the
 * server does: `time`, `level`, `msg`, then the fields.
 *
 * @param level - Lowest level written.
 * @param write - Where lines go (tests replace it).
 * @returns The logger.
 */
export function jsonLogger(
  level: LogLevel,
  write: (line: string) => void = (line) => process.stdout.write(line),
): ProxyLogger {
  const log =
    (at: LogLevel) =>
    (message: string, fields: LogFields = {}): void => {
      if (RANK[at] < RANK[level]) return;
      write(
        `${JSON.stringify({ time: new Date().toISOString(), level: at, msg: message, ...fields })}\n`,
      );
    };
  return { debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') };
}
