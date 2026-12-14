import { z } from 'zod';
import {
  cutToLength,
  IdSchema,
  MIN_SECRET_LENGTH,
  RepoUrlSchema,
  TimestampSchema,
} from './common.js';
import { RUNNER_AUTH_ERROR_CODES, RUNNER_AUTH_HTTP_STATUS } from './runner-tokens.js';
import type { SessionRole } from './session-meta.js';
import { isTerminalSessionStatus, type SessionStatus } from './status.js';

/*
 * Git in a sandbox: commit ids and branch names as events and DTOs carry
 * them, and the short-lived repository credential a runner asks the server
 * for when git needs one (clone, fetch, push).
 *
 * The credential is the only secret the protocol carries. It exists in one
 * schema, `GitCredentialResponseSchema`, the body of one route that only a
 * runner token opens. No event, runner command, WebSocket message or browser
 * DTO has a field for it, so it cannot be stored in `session_events` or
 * `runner_commands`, nor reach a browser. See docs/protocol.md, "Git
 * credentials".
 */

/**
 * Schema of a git commit id: 40 (SHA-1) or 64 (SHA-256) lowercase
 * hexadecimal characters.
 *
 * @remarks
 * An identifier: event redaction keeps it as it is, like a digest.
 */
export const GitShaSchema = z
  .string()
  .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, 'Invalid commit id');

/** Longest branch name the protocol carries, in characters. */
export const MAX_GIT_REF_LENGTH = 255;

/**
 * Schema of a branch name as git or the git host reports it, for display
 * only.
 *
 * @remarks
 * Any non-empty text: a host's branch can use characters the product's own
 * names never do, and a redacted name (`[redacted]`) must stay valid in a
 * stored event. Never hand such a value to git: use {@link GitRefNameSchema}
 * for that.
 */
export const GitRefTextSchema = z.string().min(1).max(MAX_GIT_REF_LENGTH);

/**
 * Tells whether a string is a branch name that is safe to hand to git as an
 * argument.
 *
 * @remarks
 * The rules of `git check-ref-format --branch`: no leading `-` (git would
 * read an option), no control character, space, `~`, `^`, `:`, `?`, `*`, `[`
 * or backslash, no `..` or `@{`, not `@` alone, no trailing `.`, and no
 * empty, `.`-led or `.lock`-ended component.
 *
 * @param name - Candidate branch name.
 * @returns True when git accepts it as a branch name.
 */
export function isSafeGitRefName(name: string): boolean {
  if (name.length === 0 || name.length > MAX_GIT_REF_LENGTH) return false;
  if (name === '@' || name.startsWith('-') || name.endsWith('.')) return false;
  if (name.includes('..') || name.includes('@{') || /[~^:?*[\\]/.test(name)) return false;
  for (let index = 0; index < name.length; index++) {
    const code = name.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  return name
    .split('/')
    .every((part) => part !== '' && !part.startsWith('.') && !part.endsWith('.lock'));
}

/**
 * Schema of a branch name a runner may pass to git ({@link isSafeGitRefName}).
 *
 * @remarks
 * Wider than `GitBranchNameSchema` (the names the product itself creates):
 * a repository's default branch is chosen on the host.
 */
export const GitRefNameSchema = z
  .string()
  .min(1)
  .max(MAX_GIT_REF_LENGTH)
  .refine(isSafeGitRefName, 'Invalid branch name');

/** Longest commit subject the protocol carries, in characters. */
export const MAX_COMMIT_SUBJECT_LENGTH = 200;

/**
 * Returns the subject of a commit message: its first line, trimmed and cut
 * to {@link MAX_COMMIT_SUBJECT_LENGTH}.
 *
 * @param message - Full commit message.
 * @returns The subject; empty for an empty message.
 */
export function commitSubject(message: string): string {
  const firstLine = /^[^\r\n]*/.exec(message)?.[0] ?? '';
  return cutToLength(firstLine.trim(), MAX_COMMIT_SUBJECT_LENGTH).trimEnd();
}

/** Schema of a commit as lists show it: its id, subject and author date. */
export const GitCommitSummarySchema = z.object({
  sha: GitShaSchema,
  /** First line of the message ({@link commitSubject}); empty when the commit has none. */
  subject: z.string().max(MAX_COMMIT_SUBJECT_LENGTH),
  /** Author date, or null when unknown. */
  authoredAt: TimestampSchema.nullable(),
});

/** A commit as lists show it. */
export type GitCommitSummary = z.infer<typeof GitCommitSummarySchema>;

/** Most commits one `branch.pushed` event lists; `commitCount` counts the others. */
export const MAX_PUSHED_COMMITS = 50;

/**
 * Schema of one commit listed by a `branch.pushed` event.
 *
 * @remarks
 * `replaces` is the evidence that a forced push rewrote a commit: the id of
 * a commit the push removed from the branch (reachable from the previous
 * head, not from the new one) that carried the same change as this one: the
 * same diff, line for line, whitespace included. The runner tells with
 * {@link PUSHED_COMMIT_PATCH_ID_ARGS}, so a rebase names one for each commit
 * it moved, and an amend that changes the content names none. Null for a
 * new commit, when the runner cannot tell, and always in a push that is not
 * forced. Nothing else says that two commits are the same change: not their
 * subject, not their author date.
 */
export const PushedCommitSchema = GitCommitSummarySchema.extend({
  /** The removed commit this one rewrites, or null. */
  replaces: GitShaSchema.nullable(),
});

/** One commit listed by a `branch.pushed` event. */
export type PushedCommit = z.infer<typeof PushedCommitSchema>;

/**
 * Arguments of the git command that identifies the change of a commit, for
 * `replaces`: `git patch-id --verbatim`. The commit's diff goes to its
 * standard input, and the first word of its output is the id.
 *
 * @remarks
 * Two commits carry the same change exactly when these ids are equal. The
 * id covers the diff whatever the message, the parent, the dates, the blob
 * ids and the line numbers, so it survives a rebase, and it keeps every
 * character of the changed and context lines. `--verbatim` matters: without
 * it (`git patch-id`, also with `--stable`) git strips whitespace, and a
 * commit would be paired with one that only differs by indentation, which
 * changes what a Python or YAML file does; the activity would then hide
 * that commit. Needs git 2.39 or later; a runner whose git has no
 * `--verbatim` sets no `replaces` at all (commits may then be listed twice
 * after a rebase, never hidden).
 */
export const PUSHED_COMMIT_PATCH_ID_ARGS = ['patch-id', '--verbatim'] as const;

/**
 * Checks the `replaces` of the commits a push lists.
 *
 * @param push - The push's `forced` flag and listed commits.
 * @returns True when only a forced push names replaced commits, no two
 *   commits replace the same one, and no commit replaces one the push lists
 *   (a listed commit was added, not removed).
 */
export function consistentPushedCommits(push: {
  forced: boolean;
  commits: readonly Pick<PushedCommit, 'sha' | 'replaces'>[];
}): boolean {
  const replaced = push.commits.flatMap((commit) =>
    commit.replaces === null ? [] : [commit.replaces],
  );
  if (replaced.length === 0) return true;
  if (!push.forced) return false;
  const listed = new Set(push.commits.map((commit) => commit.sha));
  return new Set(replaced).size === replaced.length && replaced.every((sha) => !listed.has(sha));
}

/**
 * Returns the identity of a repository URL, for comparing two of them.
 *
 * @remarks
 * `host/path` in lowercase, without a trailing `/` or `.git`: the git hosts
 * the product works with treat owner and repository names case
 * insensitively. Only `https` URLs without credentials, query or fragment
 * have a key. The host is never rewritten beyond its case, so two URLs with
 * the same key always name the same host: git sends a credential to the
 * host it asked about, and a credential must never reach another one.
 *
 * @param repoUrl - Repository URL.
 * @returns The key, or null when the URL cannot name a repository.
 */
export function repositoryKey(repoUrl: string): string | null {
  const url = URL.parse(repoUrl);
  if (url?.protocol !== 'https:') return null;
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    return null;
  }
  const path = url.pathname
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
  const segments = path.split('/').slice(1);
  if (segments.length === 0 || segments.some((segment) => segment === '')) return null;
  return `${url.host}/${segments.join('/')}`.toLowerCase();
}

/**
 * Tells whether two repository URLs name the same repository
 * ({@link repositoryKey}).
 *
 * @param a - Repository URL.
 * @param b - Repository URL.
 * @returns True when both have a key and the keys are equal.
 */
export function sameRepository(a: string, b: string): boolean {
  const key = repositoryKey(a);
  return key !== null && key === repositoryKey(b);
}

/**
 * What git needs a credential for.
 *
 * @remarks
 * `fetch`: clone, fetch and pull (read the repository's content). `push`:
 * write to it. The server grants the least each needs and nothing else: no
 * permission on pull requests, workflows or settings (the server opens pull
 * requests itself).
 */
export const GIT_CREDENTIAL_OPERATIONS = ['fetch', 'push'] as const;

/** Schema of a git credential operation. */
export const GitCredentialOperationSchema = z.enum(GIT_CREDENTIAL_OPERATIONS);

/** What git needs a credential for, see {@link GIT_CREDENTIAL_OPERATIONS}. */
export type GitCredentialOperation = z.infer<typeof GitCredentialOperationSchema>;

/**
 * Path of the git credential route of runners, relative to the server's URL
 * (`ORCH_SERVER_URL`).
 *
 * @remarks
 * `POST` with `Authorization: Bearer <runner token>` and a
 * {@link GitCredentialRequestSchema} body. The server answers a
 * {@link GitCredentialResponseSchema} (`200`, `Cache-Control: no-store`) or
 * an error body with a code of {@link GIT_CREDENTIAL_ERROR_CODES}; an
 * error answer without such a body (a server that does not know the route
 * answers a plain 404) counts as `not_configured`. The runner token never
 * goes in the URL. Not a runner command and not a WebSocket message:
 * commands are stored and resent, and frames are buffered; a credential is
 * neither.
 *
 * @param sessionId - Session git works for.
 * @returns The path, for example `/api/runner/sessions/<id>/git-credential`.
 * @throws ZodError when the id is not a UUID.
 */
export function runnerGitCredentialPath(sessionId: string): string {
  return `/api/runner/sessions/${IdSchema.parse(sessionId)}/git-credential`;
}

/**
 * Schema of a git credential request, the body of the runner's `POST` to
 * {@link runnerGitCredentialPath}.
 *
 * @remarks
 * `repoUrl` is the repository git asks a credential for (what its
 * credential helper received). It never selects the repository: the server
 * issues credentials for the session's own repository only, and refuses a
 * request about another one (`repository_mismatch`), see
 * {@link decideGitCredential}.
 *
 * `fresh` says that git rejected the credential the runner held for this
 * repository and operation (git called its helper's `erase`, see
 * {@link mustEvictGitCredential}): the server then issues a new credential
 * and never one it has cached, which could be the rejected one. A runner
 * sets it on the first request after such an eviction only. The server
 * issues at most one fresh credential per session, repository, connection and operation in
 * {@link GIT_CREDENTIAL_FRESH_INTERVAL_MS}, and answers `rate_limited` (with
 * `retryAt`) to a sooner one, so a sandbox cannot make it ask the git host
 * for tokens in a loop.
 */
export const GitCredentialRequestSchema = z.object({
  /** Correlation id chosen by the runner; echoed in the answer, and the only thing either side logs. */
  requestId: IdSchema,
  operation: GitCredentialOperationSchema,
  /** Repository git asks about. */
  repoUrl: RepoUrlSchema,
  /** Repository selected from the frozen session snapshot. Absent for the legacy primary. */
  repositoryId: IdSchema.optional(),
  /** Asks for read-only provider API access through the specified CLI. */
  cli: z.enum(['github', 'gitlab']).optional(),
  /** True when git rejected the credential the runner held; default false. */
  fresh: z.boolean().default(false),
});

/** A git credential request, as the server reads it. */
export type GitCredentialRequest = z.infer<typeof GitCredentialRequestSchema>;

/**
 * Shortest interval between two fresh credentials (`fresh: true`) the server
 * issues for one session, repository, connection and operation, in milliseconds.
 */
export const GIT_CREDENTIAL_FRESH_INTERVAL_MS = 60_000;

/** Longest credential username or token, in characters. */
export const MAX_GIT_CREDENTIAL_LENGTH = 4096;

/**
 * Tells whether a string has no control character.
 *
 * @remarks
 * git's credential helper protocol is line based: a line break inside a
 * value would let it add attributes (another host, another password).
 *
 * @param value - Username or token.
 * @returns True when every character is printable.
 */
function hasNoControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

/**
 * Schema of a git credential, the `200` answer of the git credential route.
 *
 * @remarks
 * `token` is a secret, valid for one repository until `expiresAt`. Rules for
 * whoever holds one:
 * - register it with the process's `SecretRedactor` before anything else
 *   can see it (the schema refuses a token too short to be redacted);
 * - never write it to an event, a log line, the runner's session store, a
 *   remote URL, git's configuration or a credential store on disk: give it
 *   to git through a credential helper, in memory;
 * - never hand it to git for another repository than the one it was asked
 *   for, nor after `expiresAt` ({@link canReuseGitCredential}): git sends
 *   what its helper answers to the host it asked about;
 * - drop it when git says the host rejected it ({@link mustEvictGitCredential}).
 *
 * This schema is the only place of the protocol that can carry it.
 */
export const GitCredentialResponseSchema = z.object({
  /** The request's correlation id. */
  requestId: IdSchema,
  /** Username git presents with the token; not a secret. */
  username: z
    .string()
    .min(1)
    .max(MAX_GIT_CREDENTIAL_LENGTH)
    .refine(hasNoControlCharacter, 'Username must not contain control characters'),
  /** The secret: git's HTTPS password. */
  token: z
    .string()
    .min(MIN_SECRET_LENGTH)
    .max(MAX_GIT_CREDENTIAL_LENGTH)
    .refine(hasNoControlCharacter, 'Token must not contain control characters'),
  /** When the host stops accepting the token. */
  expiresAt: TimestampSchema,
});

/** A git credential. `token` is a secret, see {@link GitCredentialResponseSchema}. */
export type GitCredentialResponse = z.infer<typeof GitCredentialResponseSchema>;

/**
 * Error codes of the git credential route.
 *
 * @remarks
 * - `unauthorized`, `token_superseded`, `insufficient_scope`: the runner
 *   token is refused (see {@link RUNNER_AUTH_ERROR_CODES}); the route needs
 *   the `git` scope.
 * - `not_found`: no such session, or it is not attached to the token's
 *   sandbox (one code for both, so a runner learns nothing about other
 *   sandboxes).
 * - `session_closed`: the session ended (stopped, crashed or failed).
 * - `repository_mismatch`: the request is about a repository that is not
 *   the session's, or the session has none.
 * - `forbidden`: the session may not do this operation (only a worker with
 *   a branch pushes), or the git host refuses the permission.
 * - `not_configured`: the server has no git host for this repository; git
 *   goes on without a credential (a public repository still works).
 * - `repository_unavailable`: the server's identity on the git host cannot
 *   see the repository (the App is not installed on it).
 * - `rate_limited`: the git host's rate limit, or fresh credentials asked
 *   more often than {@link GIT_CREDENTIAL_FRESH_INTERVAL_MS} allows; the
 *   body's `retryAt` says when to ask again.
 * - `host_unavailable`: the git host failed or did not answer.
 * - `internal`: anything else.
 */
export const GIT_CREDENTIAL_ERROR_CODES = [
  ...RUNNER_AUTH_ERROR_CODES,
  'not_found',
  'session_closed',
  'repository_mismatch',
  'forbidden',
  'not_configured',
  'repository_unavailable',
  'rate_limited',
  'host_unavailable',
  'internal',
] as const;

/** Schema of a git credential error code. */
export const GitCredentialErrorCodeSchema = z.enum(GIT_CREDENTIAL_ERROR_CODES);

/** A git credential error code, see {@link GIT_CREDENTIAL_ERROR_CODES}. */
export type GitCredentialErrorCode = z.infer<typeof GitCredentialErrorCodeSchema>;

/** HTTP status of each git credential error code. */
export const GIT_CREDENTIAL_ERROR_HTTP_STATUS: Readonly<Record<GitCredentialErrorCode, number>> = {
  ...RUNNER_AUTH_HTTP_STATUS,
  not_found: 404,
  session_closed: 410,
  repository_mismatch: 403,
  forbidden: 403,
  not_configured: 501,
  repository_unavailable: 422,
  rate_limited: 429,
  host_unavailable: 502,
  internal: 500,
};

/**
 * Tells whether asking again later can succeed after a git credential error.
 *
 * @param code - Error code.
 * @returns True for `rate_limited`, `host_unavailable` and `internal`; the
 *   others are final for the same request.
 */
export function isRetryableGitCredentialError(code: GitCredentialErrorCode): boolean {
  return code === 'rate_limited' || code === 'host_unavailable' || code === 'internal';
}

/**
 * How long a runner waits for the answer to a git credential request, in
 * milliseconds. git then goes on without a credential and fails by itself.
 */
export const GIT_CREDENTIAL_TIMEOUT_MS = 30_000;

/**
 * Shortest remaining validity of a credential a runner hands to git, in
 * milliseconds: one that expires sooner is replaced by a new request, so a
 * push does not lose its credential half way. The server never answers a
 * credential with less than this left, or the runner would ask again at
 * once.
 */
export const GIT_CREDENTIAL_MIN_VALIDITY_MS = 60_000;

/**
 * Tells whether a runner may still hand a credential to git.
 *
 * @param expiresAt - The credential's `expiresAt`.
 * @param now - Current time, in milliseconds since the epoch.
 * @param minValidityMs - Validity it must still have.
 * @returns True when the credential stays valid for at least that long.
 */
export function isGitCredentialUsable(
  expiresAt: string,
  now: number,
  minValidityMs = GIT_CREDENTIAL_MIN_VALIDITY_MS,
): boolean {
  const expiry = Date.parse(expiresAt);
  return !Number.isNaN(expiry) && expiry - now >= minValidityMs;
}

/** What a runner remembers about a credential it holds in memory, next to the credential itself. */
export interface HeldGitCredential {
  /** The `repoUrl` of the request the credential answered. */
  repoUrl: string;
  /** The `operation` of that request. */
  operation: GitCredentialOperation;
  /** The credential's `expiresAt`. */
  expiresAt: string;
}

/**
 * Tells whether a runner may answer git with a credential it already holds,
 * without asking the server.
 *
 * @remarks
 * The rule of a runner's credential cache. Git asks its helper about every
 * HTTPS remote it talks to in a session (another remote, a submodule), and
 * sends whatever the helper answers to that remote's host. The server
 * compares the repository only when it is asked, so a held credential must
 * be bound to the repository it was issued for: it answers a request only
 * when that request is about the same repository ({@link sameRepository}),
 * for the same operation, and it stays valid long enough. Anything else is a
 * new request to the server, which refuses another repository
 * (`repository_mismatch`): git then gets no credential.
 *
 * @param held - What the runner remembers about the credential.
 * @param request - What git asks now.
 * @param now - Current time, in milliseconds since the epoch.
 * @param minValidityMs - Validity the credential must still have.
 * @returns True when the held credential may be handed to git.
 */
export function canReuseGitCredential(
  held: HeldGitCredential,
  request: Pick<GitCredentialRequest, 'operation' | 'repoUrl'>,
  now: number,
  minValidityMs = GIT_CREDENTIAL_MIN_VALIDITY_MS,
): boolean {
  return (
    sameRepository(held.repoUrl, request.repoUrl) &&
    held.operation === request.operation &&
    isGitCredentialUsable(held.expiresAt, now, minValidityMs)
  );
}

/** What git tells its credential helper to erase: a credential the host rejected. */
export interface ErasedGitCredential {
  /** Repository git used the credential for, built like the `repoUrl` of a request. */
  repoUrl: string;
  /** The rejected password, when git gives it; null otherwise. */
  token: string | null;
}

/**
 * Tells whether git's `erase` must evict a credential a runner holds.
 *
 * @remarks
 * Git calls its helper's `erase` when the host rejected a credential, for
 * example a token revoked before its `expiresAt`. {@link canReuseGitCredential}
 * cannot see that: it would hand the rejected token out again until it
 * nears expiry. So the helper never ignores `erase`: it drops the held
 * credential when git erases the one of the same repository
 * ({@link sameRepository}) with the same token, or of that repository without
 * naming a password. An older token of the repository, already replaced,
 * evicts nothing. The next `get` then finds nothing to reuse and asks the
 * server, with `fresh: true`. Erasing is harmless for anyone who can call
 * the helper: it only costs a request.
 *
 * @param held - Repository and token of the held credential.
 * @param erased - What git asked to erase.
 * @returns True when the held credential is the rejected one.
 */
export function mustEvictGitCredential(
  held: Pick<HeldGitCredential, 'repoUrl'> & Pick<GitCredentialResponse, 'token'>,
  erased: ErasedGitCredential,
): boolean {
  return (
    sameRepository(held.repoUrl, erased.repoUrl) &&
    (erased.token === null || erased.token === held.token)
  );
}

/** What the server knows of the session a git credential is asked for. */
export interface GitCredentialSessionInput {
  /** Session status. */
  status: SessionStatus;
  /** Session role. */
  role: SessionRole;
  /** The session's repository, or null when it has none. */
  repoUrl: string | null;
  /** The session's branch, or null when it has none. */
  branch: string | null;
}

/**
 * Outcome of {@link decideGitCredential}: the access to issue, or the error
 * to answer.
 */
export type GitCredentialDecision =
  | {
      /** A credential may be issued. */
      allowed: true;
      /** Access to the repository's content the credential carries, and nothing more. */
      access: 'read' | 'write';
    }
  | {
      /** No credential. */
      allowed: false;
      /** Error to answer. */
      code: GitCredentialErrorCode;
    };

/**
 * Decides whether a session may get a git credential, and with which
 * access. The server applies it after it checked that the session is
 * attached to the sandbox of the runner token.
 *
 * @remarks
 * The rules that keep a credential where it belongs:
 * 1. a session that ended gets none (`session_closed`);
 * 2. the request must be about the session's own repository
 *    ({@link sameRepository}), else `repository_mismatch`: the credential is
 *    always issued for the repository of the session row, never for one the
 *    request names;
 * 3. `fetch` gets read access. `push` gets write access, and only for a
 *    worker session that has a branch (`forbidden` otherwise): an
 *    orchestrator or a reviewer never writes to the repository.
 *
 * The git host limits a credential to a repository, not to a branch:
 * protect the default branch on the host.
 *
 * @param session - Status, role, repository and branch of the session.
 * @param request - Operation and repository of the request.
 * @returns The decision.
 */
export function decideGitCredential(
  session: GitCredentialSessionInput,
  request: Pick<GitCredentialRequest, 'operation' | 'repoUrl'>,
): GitCredentialDecision {
  if (isTerminalSessionStatus(session.status)) return { allowed: false, code: 'session_closed' };
  if (session.repoUrl === null || !sameRepository(session.repoUrl, request.repoUrl)) {
    return { allowed: false, code: 'repository_mismatch' };
  }
  if (request.operation === 'fetch') return { allowed: true, access: 'read' };
  if (session.role !== 'worker' || session.branch === null) {
    return { allowed: false, code: 'forbidden' };
  }
  return { allowed: true, access: 'write' };
}
