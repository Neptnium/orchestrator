import { z } from 'zod';
import { MAX_PULL_REQUEST_BODY_LENGTH, MAX_PULL_REQUEST_TITLE_LENGTH } from './pull-requests.js';

/**
 * Runner-token route of the agent's edit of its own pull request
 * (`gh pr edit`, `gh pr ready`, `glab mr update` in the sandbox).
 */
export const RUNNER_PULL_REQUEST_EDIT_ROUTE = '/api/runner/sessions/:sessionId/pull-request';

/**
 * Builds the runner route of the agent's pull request edit.
 * @param sessionId - Session attached to the runner's sandbox.
 * @returns The path relative to the server's base URL.
 */
export function runnerPullRequestEditPath(sessionId: string): string {
  return RUNNER_PULL_REQUEST_EDIT_ROUTE.replace(':sessionId', encodeURIComponent(sessionId));
}

/**
 * Schema of the agent's edit of its pull request, sent by the runner.
 *
 * @remarks
 * Only the session's own pull request (the one it opened or that is linked
 * to it) can change, and only its title, description and draft state: the
 * server refuses another number. At least one change.
 */
export const RunnerPullRequestEditSchema = z
  .strictObject({
    /** The pull request the agent named; absent: the session's own. */
    number: z.int().min(1).optional(),
    /**
     * The URL the agent named it by: the server refuses it unless it is the
     * session's own pull request's (a same number in another repository).
     */
    url: z.string().max(2000).optional(),
    /**
     * The repository `--repo` / `-R` named (`owner/name`, `host/owner/name`
     * or a URL): refused unless it is the session's pull request's.
     */
    repository: z.string().max(500).optional(),
    /** New title. */
    title: z.string().trim().min(1).max(MAX_PULL_REQUEST_TITLE_LENGTH).optional(),
    /** New description (Markdown); may be empty. */
    body: z.string().max(MAX_PULL_REQUEST_BODY_LENGTH).optional(),
    /** True: back to draft; false: ready for review. */
    draft: z.boolean().optional(),
  })
  .refine(
    (edit) => edit.title !== undefined || edit.body !== undefined || edit.draft !== undefined,
    { error: 'Nothing to change: give a title, a description or the draft state.' },
  );

/** The agent's pull request edit, see {@link RunnerPullRequestEditSchema}. */
export type RunnerPullRequestEdit = z.infer<typeof RunnerPullRequestEditSchema>;

/**
 * Why an edit of the session's pull request was refused.
 *
 * - `no_pull_request`: the session has none (open one first).
 * - `not_own`: the number names another pull request than the session's.
 * - `forbidden`: the session may not open pull requests, so may not edit one.
 * - `closed`: the pull request is merged or closed.
 * - `unsupported`: the connection cannot change this (a host without draft
 *   changes, for instance).
 * - `rate_limited`: the session asked the git host too often (the limit it
 *   shares with opening one); the message says when to try again.
 * - `partial`: the git host made part of it (the title and description)
 *   and refused the rest (the draft state); the message says which.
 * - `host_error`: the git host refused or failed; nothing changed.
 */
export const PullRequestEditErrorCodeSchema = z.enum([
  'no_pull_request',
  'not_own',
  'forbidden',
  'closed',
  'unsupported',
  'rate_limited',
  'partial',
  'host_error',
]);

/** A pull request edit refusal code, see {@link PullRequestEditErrorCodeSchema}. */
export type PullRequestEditErrorCode = z.infer<typeof PullRequestEditErrorCodeSchema>;

/**
 * Schema of the server's answer to the agent's pull request edit: what the
 * pull request is now, or why nothing changed.
 */
export const RunnerPullRequestEditOutcomeSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('edited'),
    number: z.int().min(1),
    url: z.string(),
    title: z.string(),
    draft: z.boolean(),
  }),
  z.object({
    outcome: z.literal('refused'),
    code: PullRequestEditErrorCodeSchema,
    message: z.string(),
  }),
]);

/** The answer to the agent's pull request edit, see {@link RunnerPullRequestEditOutcomeSchema}. */
export type RunnerPullRequestEditOutcome = z.infer<typeof RunnerPullRequestEditOutcomeSchema>;

/**
 * Audit action of the agent's edit of its own pull request: success, a
 * refusal (`denied`) or the host's failure (`failure`).
 */
export const PULL_REQUEST_EDIT_AUDIT_ACTIONS = ['pull_request.edit'] as const;
