import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { describeErrorBody, describeFetchFailure } from './gitlab-http.js';

/*
 * GitLab's OAuth endpoints (docs.gitlab.com, api/oauth2): the token
 * endpoint for the authorization code (with PKCE) and for refreshes, and the
 * revocation endpoint. Form posts to the GitLab's base URL, never redirected:
 * the application secret and the tokens only ever go to `<baseUrl>/oauth/…`.
 */

/** Time limit of one OAuth call, in milliseconds. */
const OAUTH_TIMEOUT_MS = 15_000;

/** What GitLab's token endpoint answers. */
const TokenAnswerSchema = z.object({
  access_token: z.string().min(1).max(4096),
  refresh_token: z.string().min(1).max(4096),
  token_type: z.string().optional(),
  expires_in: z.number().int().positive().optional(),
  scope: z.string().max(2000).optional(),
  created_at: z.number().optional(),
});

/** An access token and the refresh token that renews it. */
export interface GitLabTokenGrant {
  /** The access token: `Authorization: Bearer` of every API call. Secret. */
  accessToken: string;
  /** The refresh token, valid once. Secret. */
  refreshToken: string;
  /** When the access token expires, measured from when the request was sent. */
  expiresAt: Date;
  /** Scopes GitLab granted. */
  scopes: string[];
}

/**
 * Why an OAuth call failed.
 *
 * @remarks
 * - `invalid_grant`: GitLab refused the code or the refresh token (used,
 *   expired, revoked, another redirect URI, a wrong PKCE verifier).
 * - `invalid_client`: GitLab refused the application (unknown id, wrong
 *   secret: the application was deleted or its secret renewed).
 * - `rejected`: another refusal (a 4xx without one of those codes).
 * - `host_unavailable`: GitLab failed (5xx), did not answer, or answered
 *   something unusable.
 */
export type GitLabOAuthErrorCode =
  'invalid_grant' | 'invalid_client' | 'rejected' | 'host_unavailable';

/** Failure of a GitLab OAuth call; its message never quotes a secret. */
export class GitLabOAuthError extends Error {
  /** What went wrong. */
  readonly code: GitLabOAuthErrorCode;
  /** HTTP status of GitLab's answer, if it answered. */
  readonly status: number | null;

  /**
   * Creates the error.
   *
   * @param code - What went wrong.
   * @param message - Reason, free of secrets.
   * @param status - HTTP status, when GitLab answered.
   */
  constructor(code: GitLabOAuthErrorCode, message: string, status: number | null = null) {
    super(message);
    this.name = 'GitLabOAuthError';
    this.code = code;
    this.status = status;
  }
}

/** The application of a connection, as the token endpoint needs it. */
export interface GitLabOAuthApplication {
  /** The GitLab's base URL (origin). */
  baseUrl: string;
  /** The application id (`client_id`). */
  applicationId: string;
  /** The application secret (`client_secret`). Secret. */
  secret: string;
  /** The redirect URI registered in the application. */
  redirectUri: string;
}

/** Options of the OAuth calls (test seams and redaction). */
export interface GitLabOAuthOptions {
  /** Aborts the call. */
  signal?: AbortSignal;
  /** Removes known secrets from GitLab's text before it enters an error message. */
  redact?: (text: string) => string;
  /** Clock, milliseconds since the epoch. */
  now?: () => number;
}

/**
 * Creates a PKCE verifier and its `S256` challenge.
 *
 * @returns 256 random bits in base64url (43 characters, RFC 7636's range),
 *   and the base64url SHA-256 of that text.
 */
export function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: pkceChallenge(verifier) };
}

/**
 * Computes the `S256` challenge of a PKCE verifier.
 *
 * @param verifier - The verifier.
 * @returns base64url(SHA-256(verifier)).
 */
export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

/**
 * Exchanges an authorization code for tokens.
 *
 * @param application - The connection's application.
 * @param input - The `code` GitLab sent back and the PKCE `verifier` kept with the state.
 * @param options - Signal, redaction, clock.
 * @returns The tokens.
 * @throws GitLabOAuthError when GitLab refuses or fails.
 */
export function exchangeGitLabCode(
  application: GitLabOAuthApplication,
  input: { code: string; verifier: string },
  options: GitLabOAuthOptions = {},
): Promise<GitLabTokenGrant> {
  return tokenRequest(
    application,
    {
      grant_type: 'authorization_code',
      code: input.code,
      code_verifier: input.verifier,
    },
    options,
  );
}

/**
 * Renews an access token with its refresh token. GitLab invalidates both
 * old tokens when it answers: store the new pair before anything else uses
 * it, and never refresh twice with the same refresh token.
 *
 * @param application - The connection's application.
 * @param refreshToken - The current refresh token.
 * @param options - Signal, redaction, clock.
 * @returns The new tokens.
 * @throws GitLabOAuthError when GitLab refuses or fails.
 */
export function refreshGitLabToken(
  application: GitLabOAuthApplication,
  refreshToken: string,
  options: GitLabOAuthOptions = {},
): Promise<GitLabTokenGrant> {
  return tokenRequest(
    application,
    { grant_type: 'refresh_token', refresh_token: refreshToken },
    options,
  );
}

/**
 * Revokes a token (`POST /oauth/revoke`): GitLab answers 200 for any token,
 * known or not (RFC 7009).
 *
 * @param application - The connection's application.
 * @param token - The access or refresh token.
 * @param options - Signal, redaction.
 * @throws GitLabOAuthError when GitLab refuses or fails.
 */
export async function revokeGitLabToken(
  application: GitLabOAuthApplication,
  token: string,
  options: GitLabOAuthOptions = {},
): Promise<void> {
  await post(
    application.baseUrl,
    '/oauth/revoke',
    {
      client_id: application.applicationId,
      client_secret: application.secret,
      token,
    },
    options,
  );
}

/**
 * Sends a token request and reads its answer.
 *
 * @param application - The connection's application.
 * @param grant - The grant's own parameters.
 * @param options - Signal, redaction, clock.
 * @returns The tokens.
 * @throws GitLabOAuthError when GitLab refuses or fails.
 */
async function tokenRequest(
  application: GitLabOAuthApplication,
  grant: Record<string, string>,
  options: GitLabOAuthOptions,
): Promise<GitLabTokenGrant> {
  const sentAt = (options.now ?? Date.now)();
  const body = await post(
    application.baseUrl,
    '/oauth/token',
    {
      ...grant,
      client_id: application.applicationId,
      client_secret: application.secret,
      redirect_uri: application.redirectUri,
    },
    options,
  );
  const parsed = TokenAnswerSchema.safeParse(body);
  if (!parsed.success) {
    throw new GitLabOAuthError('host_unavailable', 'GitLab answered a token without its fields');
  }
  const answer = parsed.data;
  return {
    accessToken: answer.access_token,
    refreshToken: answer.refresh_token,
    // GitLab's default when it says nothing: two hours.
    expiresAt: new Date(sentAt + (answer.expires_in ?? 7200) * 1000),
    scopes: (answer.scope ?? '').split(/\s+/).filter((scope) => scope !== ''),
  };
}

/**
 * Posts a form to an OAuth endpoint of the GitLab.
 *
 * @param baseUrl - The GitLab's base URL.
 * @param path - `/oauth/token` or `/oauth/revoke`.
 * @param form - The form fields.
 * @param options - Signal, redaction.
 * @returns The parsed JSON answer (null when empty).
 * @throws GitLabOAuthError when GitLab refuses or fails.
 */
async function post(
  baseUrl: string,
  path: string,
  form: Record<string, string>,
  options: GitLabOAuthOptions,
): Promise<unknown> {
  const label = `GitLab POST ${path}`;
  const redact = options.redact ?? ((text: string) => text);
  const timeout = AbortSignal.timeout(OAUTH_TIMEOUT_MS);
  const signal =
    options.signal === undefined ? timeout : AbortSignal.any([timeout, options.signal]);
  let status: number;
  let text: string;
  try {
    const response = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(form).toString(),
      signal,
      // A redirect would carry the secret elsewhere: never followed.
      redirect: 'manual',
    });
    status = response.status;
    text = await response.text();
  } catch (error) {
    const reason = timeout.aborted
      ? `no answer within ${OAUTH_TIMEOUT_MS} ms`
      : options.signal?.aborted === true
        ? 'aborted by the caller'
        : describeFetchFailure(error);
    throw new GitLabOAuthError('host_unavailable', `${label}: ${reason}`);
  }
  if (status >= 200 && status < 300) {
    if (text === '') return null;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new GitLabOAuthError(
        'host_unavailable',
        `${label} answered a body that is not JSON`,
        status,
      );
    }
  }
  const detail = redact(describeErrorBody(text));
  if (status >= 500 || status < 400) {
    throw new GitLabOAuthError(
      'host_unavailable',
      `${label} answered ${status}: ${detail}`,
      status,
    );
  }
  const code = errorCodeOf(text);
  if (code === 'invalid_grant' || code === 'invalid_client') {
    throw new GitLabOAuthError(code, `${label} answered ${status}: ${detail}`, status);
  }
  throw new GitLabOAuthError('rejected', `${label} answered ${status}: ${detail}`, status);
}

/**
 * Reads the OAuth `error` code of an error answer.
 *
 * @param text - Response body.
 * @returns The code, or null.
 */
function errorCodeOf(text: string): string | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed !== null &&
      typeof parsed === 'object' &&
      typeof (parsed as { error?: unknown }).error === 'string'
      ? (parsed as { error: string }).error
      : null;
  } catch {
    return null;
  }
}
