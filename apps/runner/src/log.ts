import { secrets } from './secrets.js';

/** Log levels, from most to least verbose. `silent` disables logging (tests). */
export const LOG_LEVELS = ['debug', 'info', 'warn', 'error', 'silent'] as const;

/** A log level, see {@link LOG_LEVELS}. */
export type LogLevel = (typeof LOG_LEVELS)[number];

/** Structured fields attached to a log line. Values must be JSON-serializable. */
export type LogFields = Record<string, unknown>;

/**
 * Structured logger writing one JSON object per line.
 *
 * @remarks
 * Never pass secrets (the runner token, environment values) in messages or
 * fields: log lines end up in `docker logs`, readable by anyone operating the
 * host.
 */
export interface Logger {
  /** Logs a debug line (per-event detail, frames sent). */
  debug(msg: string, fields?: LogFields): void;
  /** Logs an informational line (lifecycle: connected, session attached). */
  info(msg: string, fields?: LogFields): void;
  /** Logs a recoverable problem (connection lost, unknown permission request). */
  warn(msg: string, fields?: LogFields): void;
  /** Logs a failure that needs attention (disk write failed, driver crashed). */
  error(msg: string, fields?: LogFields): void;
  /**
   * Returns a logger that adds `bindings` to every line, for example
   * `{ sessionId }`.
   */
  child(bindings: LogFields): Logger;
}

/**
 * Creates a JSON-lines logger.
 *
 * @param level - Minimum level written; `silent` writes nothing.
 * @param write - Line sink, `process.stdout.write` by default (injectable for tests).
 * @param bindings - Fields added to every line.
 * @returns The logger.
 */
export function createLogger(
  level: LogLevel,
  write: (line: string) => void = (line) => process.stdout.write(line),
  bindings: LogFields = {},
): Logger {
  const threshold = LOG_LEVELS.indexOf(level);
  const emit = (lineLevel: Exclude<LogLevel, 'silent'>, msg: string, fields?: LogFields): void => {
    if (LOG_LEVELS.indexOf(lineLevel) < threshold) return;
    const line = { ts: new Date().toISOString(), level: lineLevel, msg, ...bindings, ...fields };
    write(`${secrets.redact(JSON.stringify(line, errorReplacer))}\n`);
  };
  return {
    debug: (msg, fields) => {
      emit('debug', msg, fields);
    },
    info: (msg, fields) => {
      emit('info', msg, fields);
    },
    warn: (msg, fields) => {
      emit('warn', msg, fields);
    },
    error: (msg, fields) => {
      emit('error', msg, fields);
    },
    child: (extra) => createLogger(level, write, { ...bindings, ...extra }),
  };
}

/**
 * JSON replacer that keeps the useful part of `Error` values, which
 * `JSON.stringify` would otherwise turn into `{}`.
 *
 * @param _key - Property name (unused).
 * @param value - Property value.
 * @returns A plain object for errors, the value otherwise.
 */
function errorReplacer(_key: string, value: unknown): unknown {
  if (value instanceof Error) {
    return { name: value.name, message: value.message };
  }
  return value;
}

/**
 * Formats an unknown thrown value as a message, for events and logs.
 *
 * @param error - Thrown value.
 * @returns Its message.
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
