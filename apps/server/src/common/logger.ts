import type { LoggerService } from '@nestjs/common';
import { activeTraceIds } from '../observability/tracing.js';
import { secrets } from './secrets.js';

/** Numeric weight of each log level; lines below the configured weight are dropped. */
export const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;

/** A log level, from most to least verbose. */
export type LogLevel = keyof typeof LEVELS;

/**
 * Minimal structured logger writing one JSON object per line to stdout.
 *
 * @remarks
 * Also implements Nest's `LoggerService` so framework logs share the format.
 * A line written inside a sampled span carries its `trace_id` and `span_id`,
 * so a trace and its log lines find each other. Callers must never pass
 * secrets (tokens, passwords, container env) in messages or fields.
 */
export class JsonLogger implements LoggerService {
  /**
   * Creates a logger.
   *
   * @param level - Minimum level written.
   * @param scope - Component name added to every line.
   */
  constructor(
    private readonly level: LogLevel = 'info',
    private readonly scope = 'server',
  ) {}

  /**
   * Returns a logger with the same level and another scope.
   *
   * @param scope - Component name.
   * @returns A child logger.
   */
  child(scope: string): JsonLogger {
    return new JsonLogger(this.level, scope);
  }

  /**
   * Writes a debug line.
   *
   * @param message - Message.
   * @param fields - Extra structured fields.
   */
  debug(message: unknown, fields?: unknown): void {
    this.write('debug', message, fields);
  }

  /**
   * Writes an info line.
   *
   * @param message - Message.
   * @param fields - Extra structured fields.
   */
  info(message: unknown, fields?: unknown): void {
    this.write('info', message, fields);
  }

  /**
   * Writes an info line (Nest `LoggerService.log`).
   *
   * @param message - Message.
   * @param fields - Extra structured fields or Nest context.
   */
  log(message: unknown, fields?: unknown): void {
    this.write('info', message, fields);
  }

  /**
   * Writes a warning line.
   *
   * @param message - Message.
   * @param fields - Extra structured fields.
   */
  warn(message: unknown, fields?: unknown): void {
    this.write('warn', message, fields);
  }

  /**
   * Writes an error line.
   *
   * @param message - Message or Error.
   * @param fields - Extra structured fields, stack or Nest context.
   */
  error(message: unknown, fields?: unknown): void {
    this.write('error', message, fields);
  }

  /**
   * Writes a verbose line (Nest `LoggerService.verbose`), as debug.
   *
   * @param message - Message.
   * @param fields - Extra structured fields.
   */
  verbose(message: unknown, fields?: unknown): void {
    this.write('debug', message, fields);
  }

  /**
   * Writes a warning line that is neither filtered by level nor redacted.
   *
   * @remarks
   * The one exception to "never log a secret": the first-run setup token
   * (`SetupService`) is meant to be read in the logs by the owner, once.
   * The token is registered with the redactor too, so this line is the
   * only one that can show it; every other line that would contain it gets
   * `[redacted]`. It ignores the level so that `ORCH_LOG_LEVEL=error` cannot
   * hide it. Do not use it for anything else.
   *
   * @param message - Message, including the secret.
   * @param fields - Extra structured fields.
   */
  unredactedSetupNotice(message: string, fields: Record<string, unknown>): void {
    this.write('warn', message, fields, true);
  }

  private write(level: LogLevel, message: unknown, fields: unknown, setupNotice = false): void {
    if (!setupNotice && LEVELS[level] < LEVELS[this.level]) return;
    const line: Record<string, unknown> = {
      ts: new Date().toISOString(),
      level,
      scope: this.scope,
      msg: message instanceof Error ? message.message : String(message),
    };
    const traceIds = activeTraceIds();
    if (traceIds !== null) Object.assign(line, traceIds);
    if (message instanceof Error && message.stack !== undefined) line.stack = message.stack;
    if (typeof fields === 'string') line.context = fields;
    else if (fields instanceof Error) line.error = fields.message;
    else if (fields !== null && typeof fields === 'object') Object.assign(line, fields);
    const text = JSON.stringify(line);
    process.stdout.write(`${setupNotice ? text : secrets.redact(text)}\n`);
  }
}

/** Injection token of the root {@link JsonLogger}. */
export const LOGGER = Symbol('LOGGER');
