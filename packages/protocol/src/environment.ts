import { z } from 'zod';
import { IdSchema, MIN_SECRET_LENGTH, TimestampSchema } from './common.js';
import { SECRET_ENV_NAMES } from './redaction.js';
import { RUNNER_AUTH_ERROR_CODES, RUNNER_AUTH_HTTP_STATUS } from './runner-tokens.js';

/*
 * A project's environment variables (the Environment tab): a name and a
 * write-only value, encrypted at rest by the server. No schema that goes to
 * the browser, into an event, a runner command or a WebSocket frame has a
 * field for a value: the browser only sends one (create, replace, import),
 * and only the runner's environment route answers values
 * ({@link RunnerEnvironmentResponseSchema}). See docs/protocol.md,
 * "Environment".
 */

/** Most variables one project holds. */
export const MAX_ENV_VARIABLES = 100;

/** Longest variable name, in characters. */
export const MAX_ENV_NAME_LENGTH = 128;

/** Longest value, in characters (a PEM key or a certificate fits). */
export const MAX_ENV_VALUE_LENGTH = 32 * 1024;

/**
 * Most characters a project's variables may add up to, names and values
 * together: they all go into the environment of every process the runner
 * starts for a session, which the kernel bounds.
 */
export const MAX_ENV_TOTAL_LENGTH = 256 * 1024;

/**
 * Prefixes no project variable may start with, compared without case: the
 * product's own variables (`ORCH_RUNNER_TOKEN`, the script path variables)
 * use them.
 */
export const RESERVED_ENV_PREFIXES = ['ORCH_'] as const;

/**
 * Names no project variable may have, compared without case.
 *
 * @remarks
 * The sandbox's own variables (a project cannot move the agent's home or
 * search path), and the credential variables of {@link SECRET_ENV_NAMES},
 * which the runner hands only to the process that needs them: a project
 * variable must not stand in for them (git credentials come from the
 * server, see "Git credentials").
 */
export const RESERVED_ENV_NAMES: readonly string[] = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'PWD',
  'OLDPWD',
  'SHLVL',
  'HOSTNAME',
  ...SECRET_ENV_NAMES,
];

/**
 * Tells whether a variable name is kept for the product or the sandbox.
 *
 * @param name - A variable name.
 * @returns True when it starts with a {@link RESERVED_ENV_PREFIXES} entry or
 *   is one of {@link RESERVED_ENV_NAMES}, case ignored.
 */
export function isReservedEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    RESERVED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix)) ||
    RESERVED_ENV_NAMES.includes(upper)
  );
}

/**
 * Schema of a variable name: a POSIX shell name (a letter or `_`, then
 * letters, digits and `_`), not reserved ({@link isReservedEnvName}).
 */
export const EnvVarNameSchema = z
  .string()
  .min(1)
  .max(MAX_ENV_NAME_LENGTH)
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'Use letters, digits and "_", not starting with a digit')
  .refine((name) => !isReservedEnvName(name), 'This name is reserved');

/**
 * Schema of a value, as the browser sends it and the runner receives it.
 *
 * @remarks
 * Any text without a NUL character (the environment cannot hold one),
 * several lines included. An empty value is a variable that is not set: it
 * is listed with `set: false` and not passed to the sandbox. A value
 * shorter than `MIN_SECRET_LENGTH` is passed but cannot be redacted (the
 * redactor ignores short values, which would match ordinary text); the
 * Environment tab warns before saving one.
 */
export const EnvValueSchema = z
  .string()
  .max(MAX_ENV_VALUE_LENGTH)
  .refine((value) => !value.includes('\0'), 'Value must not contain a NUL character');

/**
 * Tells whether a value is long enough for the redactor to replace it.
 *
 * @param value - A value.
 * @returns True when it has at least `MIN_SECRET_LENGTH` characters.
 */
export function isRedactableEnvValue(value: string): boolean {
  return value.length >= MIN_SECRET_LENGTH;
}

/**
 * Schema of a variable as the API lists it: its name and whether it has a
 * value, never the value.
 *
 * @remarks
 * Strict: a body with any other field (a `value`) is refused, so a server
 * that put one there by mistake fails the client's parse instead of showing
 * it.
 */
export const EnvironmentVariableSchema = z.strictObject({
  name: z.string(),
  /** True when a non-empty value is stored. */
  set: z.boolean(),
  /** When the value was last saved. */
  updatedAt: TimestampSchema,
});

/** A variable as the API lists it (no value). */
export type EnvironmentVariable = z.infer<typeof EnvironmentVariableSchema>;

/** Schema of `GET /api/projects/:id/environment`: the variables, by name. */
export const EnvironmentVariableListSchema = z
  .array(EnvironmentVariableSchema)
  .max(MAX_ENV_VARIABLES);

/** The variables of a project, by name. */
export type EnvironmentVariableList = z.infer<typeof EnvironmentVariableListSchema>;

/**
 * Schema of `PUT /api/projects/:id/environment/:name`: creates the variable
 * `:name` (201) or replaces its value (200), answered with the
 * {@link EnvironmentVariableSchema} (no value).
 */
export const PutEnvironmentVariableRequestSchema = z.object({ value: EnvValueSchema });

/** Body of `PUT /api/projects/:id/environment/:name`. */
export type PutEnvironmentVariableRequest = z.infer<typeof PutEnvironmentVariableRequestSchema>;

/** Schema of a variable with its value, as an import or the runner route carries it. */
export const EnvVarEntrySchema = z.object({
  name: EnvVarNameSchema,
  value: EnvValueSchema,
});

/** A variable with its value. Its `value` is a secret. */
export type EnvVarEntry = z.infer<typeof EnvVarEntrySchema>;

/**
 * Schema of `POST /api/projects/:id/environment/import` ("Paste .env"):
 * creates or replaces several variables in one transaction.
 *
 * @remarks
 * The browser builds it with {@link parseDotEnv}. Names are unique. The
 * answer is the whole {@link EnvironmentVariableListSchema} after the
 * import; a project that would hold more than {@link MAX_ENV_VARIABLES}
 * variables or {@link MAX_ENV_TOTAL_LENGTH} characters is refused as a
 * whole (`EnvironmentApiError`, `limit_reached`).
 */
export const ImportEnvironmentRequestSchema = z.object({
  variables: z
    .array(EnvVarEntrySchema)
    .min(1)
    .max(MAX_ENV_VARIABLES)
    .refine(
      (variables) => new Set(variables.map((variable) => variable.name)).size === variables.length,
      'Duplicate name',
    ),
});

/** Body of `POST /api/projects/:id/environment/import`. */
export type ImportEnvironmentRequest = z.infer<typeof ImportEnvironmentRequestSchema>;

/**
 * Error codes of the environment routes.
 *
 * @remarks
 * `limit_reached`: the change would leave the project with more than
 * {@link MAX_ENV_VARIABLES} variables or {@link MAX_ENV_TOTAL_LENGTH}
 * characters. The message names which; it never quotes a value.
 * `encryption_key_missing`: the server has no `ORCH_ENVIRONMENT_KEY`, so it
 * stores no value (it still lists, deletes and stores empty variables).
 */
export const ENVIRONMENT_ERROR_CODES = ['limit_reached', 'encryption_key_missing'] as const;

/** Schema of an environment error code. */
export const EnvironmentErrorCodeSchema = z.enum(ENVIRONMENT_ERROR_CODES);

/** An environment error code, see {@link ENVIRONMENT_ERROR_CODES}. */
export type EnvironmentErrorCode = z.infer<typeof EnvironmentErrorCodeSchema>;

/** HTTP status of an environment error. */
export const ENVIRONMENT_ERROR_HTTP_STATUS = 409;

/**
 * Counts the characters a set of variables adds up to, for
 * {@link MAX_ENV_TOTAL_LENGTH}.
 *
 * @param variables - Names and values.
 * @returns The sum of the lengths of every name and value.
 */
export function environmentLength(variables: readonly EnvVarEntry[]): number {
  return variables.reduce(
    (total, variable) => total + variable.name.length + variable.value.length,
    0,
  );
}

/** A line of a pasted `.env` that {@link parseDotEnv} skipped. */
export interface DotEnvError {
  /** Line number, from 1 (the first line of a quoted value that spans several). */
  line: number;
  /** Why the line was skipped; never quotes the value. */
  message: string;
}

/** What {@link parseDotEnv} read. */
export interface DotEnvParseResult {
  /** The variables, in the order of their last definition; a name defined twice keeps the last. */
  variables: EnvVarEntry[];
  /** The lines skipped. */
  errors: DotEnvError[];
}

/**
 * Reads the text pasted into "Paste .env".
 *
 * @remarks
 * A documented subset of the `.env` format:
 * - lines end with `\n` or `\r\n`; empty lines and lines starting with `#`
 *   are skipped;
 * - a line is `NAME=VALUE`, optionally after `export `; spaces around the
 *   name and the `=` are ignored;
 * - an unquoted value is trimmed and ends before ` #` (a comment);
 * - a value in single quotes is taken as written;
 * - a value in double quotes understands `\n`, `\r`, `\t`, `\"` and `\\`,
 *   and may span several lines until its closing quote;
 * - after a closing quote only spaces and a `#` comment may follow.
 *
 * A line with an invalid or reserved name ({@link EnvVarNameSchema}), no
 * `=`, a quote that never closes, or a value too long is skipped and
 * reported; past {@link MAX_ENV_VARIABLES} names, the next ones are too.
 *
 * @param text - The pasted text.
 * @returns The variables read and the lines skipped.
 */
export function parseDotEnv(text: string): DotEnvParseResult {
  const lines = text.split(/\r?\n/);
  const variables = new Map<string, string>();
  const errors: DotEnvError[] = [];
  for (let index = 0; index < lines.length; index++) {
    const lineNumber = index + 1;
    // Only the start is trimmed: a quoted value keeps the spaces it ends its line with.
    const line = (lines[index] ?? '').trimStart();
    if (line.trimEnd() === '' || line.startsWith('#')) continue;
    const assignment = line.startsWith('export ') ? line.slice('export '.length).trimStart() : line;
    const equals = assignment.indexOf('=');
    if (equals < 0) {
      errors.push({ line: lineNumber, message: 'Expected NAME=VALUE' });
      continue;
    }
    const name = assignment.slice(0, equals).trim();
    const rawValue = assignment.slice(equals + 1);
    const rest = rawValue.trimStart();
    let value: string;
    let trailing = '';
    if (rest.startsWith("'")) {
      const end = rest.indexOf("'", 1);
      if (end < 0) {
        errors.push({ line: lineNumber, message: 'Unterminated single quote' });
        continue;
      }
      value = rest.slice(1, end);
      trailing = rest.slice(end + 1);
    } else if (rest.startsWith('"')) {
      const read = readDoubleQuoted(rest.slice(1), lines, index);
      if (read === null) {
        errors.push({ line: lineNumber, message: 'Unterminated double quote' });
        break;
      }
      value = read.value;
      trailing = read.trailing;
      index = read.lastLine;
    } else {
      const comment = rawValue.search(/\s#/);
      value = (comment < 0 ? rawValue : rawValue.slice(0, comment)).trim();
    }
    if (trailing.trim() !== '' && !trailing.trim().startsWith('#')) {
      errors.push({ line: lineNumber, message: 'Unexpected text after the closing quote' });
      continue;
    }
    const entry = EnvVarEntrySchema.safeParse({ name, value });
    if (!entry.success) {
      const field = entry.error.issues[0]?.path[0] === 'value' ? 'value' : 'name';
      errors.push({
        line: lineNumber,
        message:
          field === 'value'
            ? 'Value too long or not allowed'
            : (entry.error.issues[0]?.message ?? 'Invalid name'),
      });
      continue;
    }
    if (!variables.has(name) && variables.size >= MAX_ENV_VARIABLES) {
      errors.push({
        line: lineNumber,
        message: `At most ${String(MAX_ENV_VARIABLES)} variables`,
      });
      continue;
    }
    variables.delete(name);
    variables.set(name, value);
  }
  return {
    variables: [...variables].map(([name, value]) => ({ name, value })),
    errors,
  };
}

/**
 * Reads a double-quoted value that may span several lines.
 *
 * @param start - The text after the opening quote, on its line.
 * @param lines - Every line of the paste.
 * @param index - Index of the line of the opening quote.
 * @returns The value, the text after the closing quote and the index of
 *   its line; null when the quote never closes.
 */
function readDoubleQuoted(
  start: string,
  lines: readonly string[],
  index: number,
): { value: string; trailing: string; lastLine: number } | null {
  const escapes: Readonly<Record<string, string>> = {
    n: '\n',
    r: '\r',
    t: '\t',
    '"': '"',
    '\\': '\\',
  };
  let value = '';
  let text = start;
  for (let line = index; line < lines.length; line++) {
    if (line > index) {
      value += '\n';
      text = lines[line] ?? '';
    }
    for (let at = 0; at < text.length; at++) {
      const char = text.charAt(at);
      if (char === '"') return { value, trailing: text.slice(at + 1), lastLine: line };
      if (char === '\\' && at + 1 < text.length) {
        const next = text.charAt(at + 1);
        value += escapes[next] ?? `\\${next}`;
        at++;
      } else {
        value += char;
      }
    }
  }
  return null;
}

/**
 * Path of the environment route of runners, relative to the server's URL
 * (`ORCH_SERVER_URL`).
 *
 * @remarks
 * `POST` with `Authorization: Bearer <runner token>` and a
 * {@link RunnerEnvironmentRequestSchema} body; answered with a
 * {@link RunnerEnvironmentResponseSchema} and `Cache-Control: no-store`.
 * The only route that answers values, and only to a runner token.
 *
 * @param sessionId - Session the runner asks for.
 * @returns The path, for example `/api/runner/sessions/<id>/environment`.
 * @throws ZodError when the id is not a UUID.
 */
export function runnerEnvironmentPath(sessionId: string): string {
  return `/api/runner/sessions/${IdSchema.parse(sessionId)}/environment`;
}

/** Schema of the body a runner sends to {@link runnerEnvironmentPath}. */
export const RunnerEnvironmentRequestSchema = z.object({
  /** Correlation id chosen by the runner; echoed in the answer, and the only thing either side logs. */
  requestId: IdSchema,
});

/** Body of the runner's environment request. */
export type RunnerEnvironmentRequest = z.infer<typeof RunnerEnvironmentRequestSchema>;

/**
 * Schema of the answer of {@link runnerEnvironmentPath}: the variables of
 * the session's project that are set, with their values.
 *
 * @remarks
 * The only schema of the protocol with a field for an environment value
 * that the server sends. A session without project gets an empty list.
 * Names are checked again on the runner's side ({@link EnvVarNameSchema}).
 */
export const RunnerEnvironmentResponseSchema = z.object({
  /** The request's correlation id. */
  requestId: IdSchema,
  variables: z.array(EnvVarEntrySchema).max(MAX_ENV_VARIABLES),
});

/** The environment a runner receives. Every `value` is a secret. */
export type RunnerEnvironmentResponse = z.infer<typeof RunnerEnvironmentResponseSchema>;

/**
 * Error codes of the runner's environment route.
 *
 * @remarks
 * `unauthorized`, `token_superseded`, `insufficient_scope`: the runner token
 * is refused (see {@link RUNNER_AUTH_ERROR_CODES}); the route needs the
 * `events` scope. `not_found`: no such
 * session, or it is not attached to the token's sandbox (one code for both).
 * `session_closed`: the session ended. `internal`: anything else, for
 * example a value that cannot be decrypted; the runner may ask again.
 */
export const RUNNER_ENVIRONMENT_ERROR_CODES = [
  ...RUNNER_AUTH_ERROR_CODES,
  'not_found',
  'session_closed',
  'internal',
] as const;

/** Schema of a runner environment error code. */
export const RunnerEnvironmentErrorCodeSchema = z.enum(RUNNER_ENVIRONMENT_ERROR_CODES);

/** A runner environment error code, see {@link RUNNER_ENVIRONMENT_ERROR_CODES}. */
export type RunnerEnvironmentErrorCode = z.infer<typeof RunnerEnvironmentErrorCodeSchema>;

/** HTTP status of each runner environment error code. */
export const RUNNER_ENVIRONMENT_HTTP_STATUS: Readonly<Record<RunnerEnvironmentErrorCode, number>> =
  {
    ...RUNNER_AUTH_HTTP_STATUS,
    not_found: 404,
    session_closed: 410,
    internal: 500,
  };

/**
 * How long a runner waits for the environment, in milliseconds. It then
 * tries again, at most {@link MAX_RUNNER_ENVIRONMENT_ATTEMPTS} times.
 */
export const RUNNER_ENVIRONMENT_TIMEOUT_MS = 30_000;

/**
 * Requests a runner makes for the environment before it gives up: it then
 * writes a fatal `agent.error` (`environment_unavailable`) and starts
 * neither the setup nor the agent.
 */
export const MAX_RUNNER_ENVIRONMENT_ATTEMPTS = 3;
