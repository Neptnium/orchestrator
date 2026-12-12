import { z } from 'zod';
import { hasDefinedField, IdSchema, MAX_PROMPT_LENGTH, TimestampSchema } from './common.js';
import { MAX_SCRIPT_COMMAND_LENGTH } from './scripts.js';

/*
 * Cues (the Cues tab): reusable shortcuts of a project, shown in the
 * composer's "+" menu. A prompt cue is sent to the agent as the user's
 * message (the prompt path, unchanged); a command cue runs in the session's
 * sandbox as a script (`session.run_script`, recorded by `script.started`
 * and `script.finished`). See docs/protocol.md, "Cues".
 */

/**
 * Kinds of cue.
 *
 * @remarks
 * `prompt`: its body is a prompt, sent as the user's message. `command`:
 * its body is a shell command, run with `/bin/sh -c` in the workspace.
 */
export const CUE_KINDS = ['prompt', 'command'] as const;

/** Schema of a cue kind. */
export const CueKindSchema = z.enum(CUE_KINDS);

/** Kind of a cue, see {@link CUE_KINDS}. */
export type CueKind = z.infer<typeof CueKindSchema>;

/** Labels of the cue kinds, as the Cues tab's badges show them. */
export const CUE_KIND_LABELS: Readonly<Record<CueKind, string>> = {
  prompt: 'Prompt',
  command: 'Command',
};

/** Most cues one project holds. */
export const MAX_CUES_PER_PROJECT = 50;

/** Longest cue name, in characters. */
export const MAX_CUE_NAME_LENGTH = 100;

/** Longest cue description, in characters. */
export const MAX_CUE_DESCRIPTION_LENGTH = 500;

/** Longest body of each kind of cue, in characters: a prompt, or a script command. */
export const MAX_CUE_BODY_LENGTH: Readonly<Record<CueKind, number>> = {
  prompt: MAX_PROMPT_LENGTH,
  command: MAX_SCRIPT_COMMAND_LENGTH,
};

/** Schema of a cue name. */
export const CueNameSchema = z.string().trim().min(1).max(MAX_CUE_NAME_LENGTH);

/** Schema of a cue body, preserving whitespace. The kind sets its length limit. */
export const CueBodySchema = z
  .string()
  .max(MAX_PROMPT_LENGTH)
  .refine((value) => value.trim().length > 0, 'Body must not be blank')
  .refine((value) => !value.includes('\0'), 'Body must not contain a NUL character');

/** Schema of a cue description in requests. */
export const CueDescriptionSchema = z.string().trim().min(1).max(MAX_CUE_DESCRIPTION_LENGTH);

/**
 * Tells whether a body fits a kind of cue.
 *
 * @param kind - The cue's kind.
 * @param body - The cue's original body.
 * @returns True for a valid body within {@link MAX_CUE_BODY_LENGTH} for the kind.
 */
export function isValidCueBody(kind: CueKind, body: string): boolean {
  return body.length <= MAX_CUE_BODY_LENGTH[kind] && CueBodySchema.safeParse(body).success;
}

/** Schema of a cue as the API returns it. */
export const CueSchema = z.object({
  id: IdSchema,
  projectId: IdSchema,
  /** Name the "+" menu and the Cues tab show ("Run checks"). */
  name: z.string(),
  kind: CueKindSchema,
  /** The prompt, or the command. */
  body: z.string(),
  /** Line shown under the name, or null. */
  description: z.string().nullable().default(null),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

/** A cue as the API returns it. */
export type Cue = z.infer<typeof CueSchema>;

/** Schema of `GET /api/projects/:id/cues`: the project's cues, oldest first. */
export const CueListSchema = z.array(CueSchema).max(MAX_CUES_PER_PROJECT);

/** The cues of a project. */
export type CueList = z.infer<typeof CueListSchema>;

/**
 * Schema of `POST /api/projects/:id/cues` ("New cue"), answered with the
 * new {@link CueSchema} (201).
 *
 * @remarks
 * A project with {@link MAX_CUES_PER_PROJECT} cues refuses another (409
 * `CueApiError`, `limit_reached`).
 */
export const CreateCueRequestSchema = z
  .object({
    name: CueNameSchema,
    kind: CueKindSchema,
    body: CueBodySchema,
    description: CueDescriptionSchema.nullish().transform((value) => value ?? null),
  })
  .refine((cue) => isValidCueBody(cue.kind, cue.body), {
    error: 'Body too long for this kind of cue',
    path: ['body'],
  });

/** Body of `POST /api/projects/:id/cues`. */
export type CreateCueRequest = z.input<typeof CreateCueRequestSchema>;

/**
 * Schema of `PATCH /api/cues/:id`: the fields to change, at least one,
 * answered with the updated {@link CueSchema}.
 *
 * @remarks
 * `description: null` removes the description. The server checks the body
 * against the cue's kind after the change ({@link isValidCueBody}) and
 * answers 422 when it does not fit.
 */
export const UpdateCueRequestSchema = z
  .object({
    name: CueNameSchema.optional(),
    kind: CueKindSchema.optional(),
    body: CueBodySchema.optional(),
    description: CueDescriptionSchema.nullable().optional(),
  })
  .refine(hasDefinedField, 'Nothing to update')
  .refine(
    (cue) => cue.kind === undefined || cue.body === undefined || isValidCueBody(cue.kind, cue.body),
    { error: 'Body too long for this kind of cue', path: ['body'] },
  );

/** Body of `PATCH /api/cues/:id`. */
export type UpdateCueRequest = z.input<typeof UpdateCueRequestSchema>;

/**
 * Schema of the answer of `POST /api/sessions/:id/cues/:cueId/run` (202):
 * the command the cue became.
 *
 * @remarks
 * For a prompt cue, `commandId` is a `session.prompt` (the prompt shows as
 * the user's message, like one typed in the composer); for a command cue, a
 * `session.run_script`, whose `script.started` names it in its origin.
 */
export const CueRunAcceptedSchema = z.object({
  commandId: IdSchema,
  kind: CueKindSchema,
});

/** Answer of the route that runs a cue. */
export type CueRunAccepted = z.infer<typeof CueRunAcceptedSchema>;

/**
 * Error codes of the cue routes.
 *
 * @remarks
 * - `limit_reached`: the project has {@link MAX_CUES_PER_PROJECT} cues;
 * - `session_closed`: the session is stopping or ended;
 * - `session_not_ready`: a command cue while the session is still
 *   starting (its setup runs, or its agent has not started);
 * - `script_running`: a command cue while another command cue of the
 *   session runs (`runningScripts`); one at a time;
 * - `unsupported`: a command cue for a session whose runner did not
 *   announce `scripts`.
 *
 * A cue of another project than the session's, or a session without
 * project, answers 404.
 */
export const CUE_ERROR_CODES = [
  'limit_reached',
  'session_closed',
  'session_not_ready',
  'script_running',
  'unsupported',
] as const;

/** Schema of a cue error code. */
export const CueErrorCodeSchema = z.enum(CUE_ERROR_CODES);

/** A cue error code, see {@link CUE_ERROR_CODES}. */
export type CueErrorCode = z.infer<typeof CueErrorCodeSchema>;

/** HTTP status of a cue error. */
export const CUE_ERROR_HTTP_STATUS = 409;
