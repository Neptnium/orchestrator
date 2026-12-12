import { z } from 'zod';
import { MediaTypeSchema, Sha256HexSchema } from './attachments.js';
import {
  cutToLength,
  IdSchema,
  LocalIdSchema,
  MIN_SECRET_LENGTH,
  TimestampSchema,
} from './common.js';
import { EventPayloadSchemas, type SessionEventType } from './events.js';
import { GitShaSchema } from './git.js';
import { WorkspaceEntryPathSchema, WorkspacePathSchema } from './workspace.js';

/** Text that replaces a redacted secret. */
export const REDACTED = '[redacted]';

/**
 * Schemas of identifiers and other checked keys in event payloads: ids,
 * timestamps, digests and commit ids. Their values are kept as they are by
 * {@link SecretRedactor.redactEventPayload}.
 */
const IDENTIFIER_SCHEMAS: ReadonlySet<z.ZodType> = new Set<z.ZodType>([
  IdSchema,
  LocalIdSchema,
  TimestampSchema,
  Sha256HexSchema,
  GitShaSchema,
]);

/**
 * Schemas of workspace paths. A list element (a changed file) naming a path
 * that holds a secret is left out by
 * {@link SecretRedactor.redactEventPayload}: a rewritten path would no
 * longer name its file.
 */
const PATH_SCHEMAS: ReadonlySet<z.ZodType> = new Set<z.ZodType>([
  WorkspacePathSchema,
  WorkspaceEntryPathSchema,
]);

/**
 * Removes the nullable, optional and default wrappers of a schema.
 *
 * @param schema - A schema.
 * @returns The innermost wrapped schema.
 */
function unwrapSchema(schema: z.ZodType): z.ZodType {
  let inner = schema;
  while (
    inner instanceof z.ZodNullable ||
    inner instanceof z.ZodOptional ||
    inner instanceof z.ZodDefault
  ) {
    inner = inner.unwrap() as z.ZodType;
  }
  return inner;
}

/**
 * Media type that replaces an attachment media type containing a secret: a
 * redacted media type would no longer match its pattern.
 */
export const REDACTED_MEDIA_TYPE = 'application/octet-stream';

/**
 * Environment variables that hold credentials. Their values are registered
 * for redaction, and child processes only get the ones they need.
 */
export const SECRET_ENV_NAMES = [
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
  'ORCH_RUNNER_TOKEN',
  'ORCH_AGENT_CREDENTIAL_KEY',
  'GITHUB_TOKEN',
  'GH_TOKEN',
] as const;

/**
 * Removes known secret values from text and structured data.
 *
 * @remarks
 * The single place where redaction rules live (F07). The runner and the
 * server each keep one process-wide instance, fill it with the values they
 * hold (tokens, passwords), and apply it where data leaves the process: log
 * lines, event payloads, outbound frames. It only knows exact values; it does
 * not guess at credential-shaped text.
 */
export class SecretRedactor {
  private values: string[] = [];

  /**
   * Registers a secret value. Empty or short values are ignored.
   *
   * @remarks
   * Its JSON-escaped form is registered too (when it differs), so text that
   * was already serialised (a log line, a frame) is redacted as well as the
   * raw value.
   *
   * @param value - The secret.
   */
  add(value: string | null | undefined): void {
    if (value === undefined || value === null || value.length < MIN_SECRET_LENGTH) return;
    const forms = [value, JSON.stringify(value).slice(1, -1)];
    const added = forms.filter((form, index) => forms.indexOf(form) === index);
    const fresh = added.filter((form) => !this.values.includes(form));
    if (fresh.length === 0) return;
    // Longest first, so a secret that contains another is replaced whole.
    this.values = [...this.values, ...fresh].sort((a, b) => b.length - a.length);
  }

  /**
   * Registers the values of the known secret variables of an environment.
   *
   * @param env - Environment, usually `process.env`.
   */
  addFromEnv(env: Record<string, string | undefined>): void {
    for (const name of SECRET_ENV_NAMES) this.add(env[name]);
  }

  /**
   * Replaces every registered secret in a string.
   *
   * @param text - Text.
   * @returns The text with each secret replaced by {@link REDACTED}.
   */
  redact(text: string): string {
    let result = text;
    for (const value of this.values) {
      if (result.includes(value)) result = result.split(value).join(REDACTED);
    }
    return result;
  }

  /**
   * Like {@link SecretRedactor.redact}, for text whose end may not have
   * arrived yet (an unterminated stream line): a tail that is the start of a
   * registered secret (4 characters or more) is replaced too, since the rest
   * of the secret would follow in the next read.
   *
   * @param text - Text that may end in the middle of a secret.
   * @returns The text with whole secrets and a partial trailing one replaced.
   */
  redactPartialTail(text: string): string {
    const result = this.redact(text);
    for (const value of this.values) {
      for (let length = Math.min(value.length - 1, result.length); length >= 4; length -= 1) {
        if (result.endsWith(value.slice(0, length))) {
          return `${result.slice(0, result.length - length)}${REDACTED}`;
        }
      }
    }
    return result;
  }

  /**
   * Splits text that may go on into what can be written now and what must
   * wait: the longest ending that is the start of a registered secret (one
   * character or more) is held back, since the text that follows may
   * complete the secret.
   *
   * @remarks
   * Whole secrets in the ready text are replaced. The held suffix uses the
   * original text, so an overlapping secret can still match in the next
   * chunk. Use {@link SecretStream} to track which part of that suffix a
   * replacement has already covered.
   *
   * @param text - Text that may be followed by more.
   * @returns Redacted `ready` text and the original `held` suffix.
   */
  splitPartialTail(text: string): { ready: string; held: string } {
    const { ready, held } = this.redactStreamPart(text, 0);
    return { ready, held };
  }

  /**
   * Redacts the next part of a {@link SecretStream} in original text offsets.
   *
   * @param text - The held suffix followed by the new chunk.
   * @param handled - Characters at the start already covered by a replacement.
   * @param ended - Whether the writer completed this text.
   * @returns Ready text, the undecided suffix, and how much of that suffix
   *   a replacement already covered.
   */
  redactStreamPart(
    text: string,
    handled: number,
    ended = false,
  ): { ready: string; held: string; handled: number } {
    let hold = 0;
    if (!ended) {
      for (const value of this.values) {
        for (let length = Math.min(value.length - 1, text.length); length > hold; length -= 1) {
          if (text.endsWith(value.slice(0, length))) {
            hold = length;
            break;
          }
        }
      }
    }
    const cut = text.length - hold;
    const matches: { start: number; end: number }[] = [];
    for (const value of this.values) {
      for (
        let start = text.indexOf(value);
        start !== -1 && start < cut;
        start = text.indexOf(value, start + 1)
      ) {
        matches.push({ start, end: start + value.length });
      }
    }
    matches.sort((a, b) => a.start - b.start);

    let cursor = handled;
    let ready = '';
    for (const { start, end } of matches) {
      if (end <= cursor) continue;
      if (start >= cursor) {
        ready += text.slice(cursor, start) + REDACTED;
      } else if (cursor === handled) {
        // A match starting in previously masked text still has new characters.
        ready += REDACTED;
      }
      cursor = end;
    }
    if (cursor < cut) ready += text.slice(cursor, cut);
    return { ready, held: text.slice(cut), handled: Math.max(0, cursor - cut) };
  }

  /**
   * Like {@link SecretRedactor.redact}, for text whose beginning may be
   * missing (the end of a message whose first part is not at hand): a head
   * that is the end of a registered secret (4 characters or more) is
   * replaced too, since the rest of the secret would be in what came before.
   * The mirror of {@link SecretRedactor.redactPartialTail}.
   *
   * @param text - Text that may begin in the middle of a secret.
   * @returns The text with whole secrets and a partial leading one replaced.
   */
  redactPartialHead(text: string): string {
    const result = this.redact(text);
    for (const value of this.values) {
      for (let length = Math.min(value.length - 1, result.length); length >= 4; length -= 1) {
        if (result.startsWith(value.slice(value.length - length))) {
          return `${REDACTED}${result.slice(length)}`;
        }
      }
    }
    return result;
  }

  /**
   * Returns a copy of a JSON-like value with every string redacted, property
   * names included: in data without a schema (a tool's arguments) a key is
   * as free-form as a value.
   *
   * @param value - Value (objects, arrays, strings, numbers, booleans, null).
   * @returns The redacted copy; the input is not modified. Two keys that
   *   become equal once redacted keep only the last one's value.
   */
  redactDeep<T>(value: T): T {
    if (this.values.length === 0) return value;
    if (typeof value === 'string') return this.redact(value) as T;
    if (Array.isArray(value)) return value.map((item: unknown) => this.redactDeep(item)) as T;
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          this.redact(key),
          this.redactDeep(item as unknown),
        ]),
      ) as T;
    }
    return value;
  }

  /**
   * Returns a copy of an event payload with every secret removed from its
   * free-form content, guided by the payload schema of its type.
   *
   * @remarks
   * {@link SecretRedactor.redactDeep} would also rewrite protocol values: a
   * secret equal to (or inside) an enum value such as a tool status, or an
   * identifier, would leave an event that no longer matches its schema, or
   * a permission answer that no longer names its request. So:
   * - enum and literal values are kept: they are protocol constants, public
   *   by definition;
   * - identifiers ({@link IdSchema}, {@link LocalIdSchema}) are kept: they
   *   are opaque correlation keys (a permission answer names its request and
   *   option by them); so are timestamps ({@link TimestampSchema}), digests
   *   ({@link Sha256HexSchema}) and commit ids ({@link GitShaSchema}), which
   *   a rewrite would make invalid;
   * - a value with several shapes (a discriminated union, such as a
   *   prompt's `source`) is redacted by the schema of the shape it has;
   * - a list element with a workspace path ({@link WorkspacePathSchema})
   *   that holds a secret is left out (a rewritten path would no longer
   *   name its file): a `files.changed` entry then only counts in the
   *   totals;
   * - free-form strings (text, titles, outputs, messages) are redacted, then
   *   cut back to their schema's maximum length when they have one (the
   *   replacement can be longer than the secret);
   * - an attachment media type ({@link MediaTypeSchema}) that contains a
   *   secret becomes {@link REDACTED_MEDIA_TYPE};
   * - arbitrary JSON (a tool's `input`) and anything else is redacted in
   *   full with {@link SecretRedactor.redactDeep}, property names included;
   * - the field names the schema defines are kept.
   *
   * @param type - Event type, which selects the payload schema.
   * @param payload - A payload valid for `type`; not modified.
   * @returns The redacted copy, still valid for `type`.
   */
  redactEventPayload<P>(type: SessionEventType, payload: P): P {
    if (this.values.length === 0) return payload;
    return this.redactBySchema(EventPayloadSchemas[type], payload) as P;
  }

  /**
   * Redacts a value according to its schema; see
   * {@link SecretRedactor.redactEventPayload}.
   *
   * @param schema - Schema the value matches.
   * @param value - The value.
   * @returns The redacted copy.
   */
  private redactBySchema(schema: z.ZodType, value: unknown): unknown {
    if (IDENTIFIER_SCHEMAS.has(schema)) return value;
    if (schema instanceof z.ZodEnum || schema instanceof z.ZodLiteral) return value;
    if (schema === MediaTypeSchema && typeof value === 'string') {
      return this.redact(value) === value ? value : REDACTED_MEDIA_TYPE;
    }
    if (schema instanceof z.ZodString && typeof value === 'string') {
      const redacted = this.redact(value);
      return schema.maxLength === null ? redacted : cutToLength(redacted, schema.maxLength);
    }
    if (
      schema instanceof z.ZodNullable ||
      schema instanceof z.ZodOptional ||
      schema instanceof z.ZodDefault
    ) {
      if (value === null || value === undefined) return value;
      return this.redactBySchema(schema.unwrap() as z.ZodType, value);
    }
    if (schema instanceof z.ZodObject && value !== null && typeof value === 'object') {
      const shape = schema.shape as Record<string, z.ZodType>;
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => {
          const field = Object.hasOwn(shape, key) ? shape[key] : undefined;
          return field === undefined
            ? [this.redact(key), this.redactDeep(item)]
            : [key, this.redactBySchema(field, item)];
        }),
      );
    }
    if (schema instanceof z.ZodArray && Array.isArray(value)) {
      const element = schema.element as z.ZodType;
      return value
        .filter((item: unknown) => !this.namesSecretPath(element, item))
        .map((item: unknown) => this.redactBySchema(element, item));
    }
    if (schema instanceof z.ZodDiscriminatedUnion) {
      // The value is valid for exactly one option: the one of its discriminator.
      const option = (schema.options as z.ZodType[]).find(
        (candidate) => candidate.safeParse(value).success,
      );
      if (option !== undefined) return this.redactBySchema(option, value);
    }
    return this.redactDeep(value);
  }

  /**
   * Tells whether a list element has a workspace path field that holds a
   * registered secret.
   *
   * @param schema - Schema of the list's elements.
   * @param value - The element.
   * @returns True when the element must be left out.
   */
  private namesSecretPath(schema: z.ZodType, value: unknown): boolean {
    if (!(schema instanceof z.ZodObject) || value === null || typeof value !== 'object') {
      return false;
    }
    const shape = schema.shape as Record<string, z.ZodType>;
    return Object.entries(value).some(([key, item]) => {
      const field = Object.hasOwn(shape, key) ? shape[key] : undefined;
      return (
        field !== undefined &&
        PATH_SCHEMAS.has(unwrapSchema(field)) &&
        typeof item === 'string' &&
        this.redact(item) !== item
      );
    });
  }
}

/**
 * Redacts an agent's text across chunks, tool events and message IDs.
 *
 * @remarks
 * A runner advertising `redaction.stream` uses one stream for each
 * ordered writer and text kind (`assistant.delta` or `reasoning.delta`)
 * within a turn. In particular, a driver's synthetic message ID can
 * change at a tool call while the writer continues the same text.
 *
 * Write nonempty results of {@link SecretStream.push} under the incoming
 * chunk's message ID. Before an intervening event or a message-ID change,
 * write {@link SecretStream.pause} under the preceding message ID. The
 * stream masks any pending prefix and keeps its matching state for the
 * next chunk. Even a single pending character is masked at a pause.
 * Call {@link SecretStream.end} only for an `end_turn` completion and
 * {@link SecretStream.cut} for cancellation, failure, truncation or detach.
 *
 * Drivers with interleaved writers must identify each writer independently
 * of synthetic IDs. If the runner cannot guarantee this for every driver
 * it can attach on the connection, it withholds `redaction.stream`.
 *
 * A secret registered during the stream is known from the next chunk on.
 * Text already written cannot be recalled.
 */
export class SecretStream {
  private held = '';
  /** Raw characters at the start of `held` already covered by a replacement. */
  private handled = 0;

  /**
   * Creates the stream of one text.
   *
   * @param redactor - The registry of the process that writes the text.
   */
  constructor(private readonly redactor: SecretRedactor) {}

  /**
   * Adds the next piece of the text.
   *
   * @param chunk - The piece.
   * @returns The text to write now, redacted; empty when all of it must wait.
   */
  push(chunk: string): string {
    const { ready, held, handled } = this.redactor.redactStreamPart(
      this.held + chunk,
      this.handled,
    );
    this.held = held;
    this.handled = handled;
    return ready;
  }

  /**
   * Masks pending text before an intervening event or message-ID change.
   *
   * @returns A replacement for newly masked text, or an empty string. The
   *   original suffix stays in memory for matching the continuation.
   */
  pause(): string {
    if (this.handled === this.held.length) return '';
    this.handled = this.held.length;
    return REDACTED;
  }

  /**
   * Ends a text its writer completed.
   *
   * @returns Pending text with complete secrets and any continuation of a
   *   previously masked prefix replaced.
   */
  end(): string {
    const ready =
      this.handled === 0 ? this.redactor.redactStreamPart(this.held, 0, true).ready : this.pause();
    this.reset();
    return ready;
  }

  /**
   * Ends a text that was cut short.
   *
   * @returns Newly held text, with a potential secret prefix of at least
   *   four characters masked. A prefix already partially masked stays masked.
   */
  cut(): string {
    const ready =
      this.held.length < MIN_SECRET_LENGTH && this.handled === 0 ? this.held : this.pause();
    this.reset();
    return ready;
  }

  private reset(): void {
    this.held = '';
    this.handled = 0;
  }
}
