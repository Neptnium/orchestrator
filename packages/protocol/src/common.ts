import { z } from 'zod';

/**
 * Version of the runner ↔ server WebSocket protocol.
 *
 * @remarks
 * Sent by the runner in `hello` and by the server in `welcome`. The server
 * refuses a runner whose major protocol version differs, because the sandbox
 * image and the server can be upgraded independently.
 */
export const PROTOCOL_VERSION = 1;

/** Path of the runner WebSocket endpoint on the server. */
export const RUNNER_WS_PATH = '/api/runner';

/** Name of the label (Docker) or annotation prefix carried by every managed resource. */
export const LABEL_PREFIX = 'orch.';

/** Name prefix of every sandbox container, so proxy and cleanup rules can target them. */
export const SANDBOX_CONTAINER_PREFIX = 'orch-sbx-';

/**
 * Name prefix of the credential volume of an agent account signed in with
 * its CLI (`orch-home-<account id>`), so proxy rules can target them.
 */
export const AGENT_HOME_VOLUME_PREFIX = 'orch-home-';

/** Maximum length of a prompt, in characters. */
export const MAX_PROMPT_LENGTH = 20_000;

/** Maximum length of a session name, in characters. */
export const MAX_SESSION_NAME_LENGTH = 100;

/** Maximum length of a session title, in characters. */
export const MAX_SESSION_TITLE_LENGTH = 200;

/**
 * Maximum length of a scheduled automation's name, in characters. Here
 * rather than in `scheduled-automations.ts` because the `automation` prompt
 * source carries the name too.
 */
export const MAX_AUTOMATION_NAME_LENGTH = 100;

/**
 * Longest message of an automation run, in characters. Here rather than in
 * `scheduled-automations.ts` because the event of a failed run carries it
 * too (`automation-events.ts`).
 */
export const MAX_AUTOMATION_RUN_MESSAGE_LENGTH = 500;

/**
 * Shortest value the redactor treats as a secret, in characters: a shorter
 * one is too likely to match ordinary text (see `SecretRedactor.add`).
 *
 * @remarks
 * A credential the protocol carries is never shorter (see
 * `GitCredentialResponseSchema`), so one that could not be redacted cannot
 * be expressed.
 */
export const MIN_SECRET_LENGTH = 8;

/**
 * Identifiers of the agent drivers a session can use.
 *
 * @remarks
 * `fake` is a scripted driver used for development and tests; it is the
 * default. The others drive real agent CLIs inside the sandbox.
 */
export const AGENT_DRIVER_IDS = [
  'fake',
  'claude-code',
  'codex',
  'gemini-cli',
  'opencode',
  'aider',
] as const;

/** Schema of an agent driver identifier. */
export const AgentDriverIdSchema = z.enum(AGENT_DRIVER_IDS);

/** Identifier of an agent driver, see {@link AGENT_DRIVER_IDS}. */
export type AgentDriverId = z.infer<typeof AgentDriverIdSchema>;

/**
 * Tells whether an object has at least one field that is not `undefined`.
 *
 * @remarks
 * Used by the update request schemas, which need at least one change: a
 * body like `{ "name": undefined }` (or `{}`) changes nothing.
 *
 * @param value - Parsed object.
 * @returns True when some field is defined.
 */
export function hasDefinedField(value: object): boolean {
  return Object.values(value as Record<string, unknown>).some((field) => field !== undefined);
}

/**
 * Cuts a string to at most `max` UTF-16 code units without leaving half of a
 * surrogate pair at the end.
 *
 * @param text - The string.
 * @param max - Largest length allowed.
 * @returns The string, cut if longer than `max`.
 */
export function cutToLength(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** Schema of an entity identifier (UUID, any version). */
export const IdSchema = z.uuid();

/**
 * Schema of a non-empty identifier chosen by a runner or driver (turn,
 * message, tool call, request, plan, task, usage meter).
 */
export const LocalIdSchema = z.string().min(1).max(200);

/** Schema of an ISO 8601 timestamp with time zone, as produced by `Date.prototype.toISOString`. */
export const TimestampSchema = z.iso.datetime({ offset: true });

/** Schema of a per-session event sequence number (starts at 1). */
export const SeqSchema = z.int().min(1);

/**
 * Schema of a link a DTO carries to a page outside the product (a pull
 * request, a check run, a review).
 *
 * @remarks
 * `https` only: the web app puts these in `href` attributes, and a
 * `javascript:` or plain `http` URL from a git host must not get there. A
 * server that holds another kind of URL sends null instead.
 */
export const HttpsUrlSchema = z.url({ protocol: /^https$/ }).max(2000);

/**
 * Schema of a git repository URL a session may clone.
 *
 * @remarks
 * Only public `https` URLs without embedded credentials are accepted tonight:
 * no secret is ever passed to a sandbox for git (see ARCHITECTURE.md, future
 * work on short-lived repository tokens).
 */
export const RepoUrlSchema = z
  .url({ protocol: /^https$/, hostname: z.regexes.domain })
  .max(500)
  .refine((value) => {
    // Checks run even after a failed format check, so parse defensively.
    const url = URL.parse(value);
    return url !== null && url.username === '' && url.password === '';
  }, 'Repository URL must not contain credentials');
