import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  decideGitCredential,
  GIT_CREDENTIAL_FRESH_INTERVAL_MS,
  GIT_CREDENTIAL_MIN_VALIDITY_MS,
  type GitCredentialErrorCode,
  type GitCredentialRequest,
  type GitCredentialResponse,
  GitCredentialResponseSchema,
} from '@app/protocol';
import { sql } from 'kysely';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { DATABASE, type Db } from '../db/database.js';
import {
  GIT_HOST_PROVIDER,
  GitHostError,
  type GitHostProvider,
  type RepositoryCredential,
} from '../git-host/git-host-provider.js';

/**
 * Most credentials the server asks of the git host for one session within
 * {@link GIT_CREDENTIAL_RATE_WINDOW_MS}, both operations together.
 *
 * @remarks
 * Every request that reaches the git host counts, whatever its outcome. A
 * runner keeps a credential for its whole lifetime (about an hour) and asks
 * again near its expiry, after a restart or after git rejected it: a few
 * requests an hour. Ten in ten minutes leaves room for a burst (several git
 * commands starting together before the first answer), and bounds what a
 * sandbox can make the server ask: every credential is a new token.
 */
export const GIT_CREDENTIAL_RATE_LIMIT = 10;

/** Sliding window of {@link GIT_CREDENTIAL_RATE_LIMIT}, in milliseconds. */
export const GIT_CREDENTIAL_RATE_WINDOW_MS = 10 * 60 * 1000;

/**
 * How long the server waits for the git host before it answers
 * `host_unavailable`, in milliseconds: shorter than the 30 s a runner waits
 * (`GIT_CREDENTIAL_TIMEOUT_MS`), so the runner gets an answer it can act on.
 */
export const GIT_CREDENTIAL_ISSUE_TIMEOUT_MS = 25_000;

/** What the runner is told for each error code. Never host detail, never a credential. */
const MESSAGES: Readonly<Record<GitCredentialErrorCode, string>> = {
  unauthorized: 'Missing or invalid runner token',
  token_superseded: 'The runner token belongs to an earlier generation of its sandbox',
  insufficient_scope: 'The runner token lacks the git scope',
  not_found: 'No such session for this runner',
  session_closed: 'The session ended',
  repository_mismatch: "The request is not about the session's repository",
  forbidden: 'This session may not get this access to the repository',
  not_configured: 'This server has no git host for this repository',
  repository_unavailable: "The server's identity on the git host cannot see the repository",
  rate_limited: 'Too many git credentials asked; ask again later',
  host_unavailable: 'The git host failed or did not answer',
  internal: 'The server could not issue a git credential',
};

/**
 * A git credential request the server refuses or could not serve.
 *
 * @remarks
 * `message` is written for the runner: one fixed sentence per code. What
 * the git host said goes to the server's log, not to the sandbox.
 */
export class GitCredentialRefusal extends Error {
  /** Error code of the answer. */
  readonly code: GitCredentialErrorCode;
  /** For `rate_limited`: the earliest time asking again can succeed. */
  readonly retryAt: Date | null;

  /**
   * Creates the refusal.
   *
   * @param code - Error code of the answer.
   * @param retryAt - Earliest time to ask again, for `rate_limited`.
   */
  constructor(code: GitCredentialErrorCode, retryAt: Date | null = null) {
    super(MESSAGES[code]);
    this.name = 'GitCredentialRefusal';
    this.code = code;
    this.retryAt = retryAt;
  }
}

/**
 * Maps a failure of the git host client to the answer of the credential
 * route, as docs/protocol.md defines ("Git credentials", "Errors").
 *
 * @param error - What the git host client rejected with.
 * @returns `not_configured` and `forbidden` as they are, `not_found` as
 *   `repository_unavailable`, `rate_limited` with its retry time, the other
 *   git host failures as `host_unavailable`, anything else as `internal`.
 */
export function refusalOfGitHostError(error: unknown): GitCredentialRefusal {
  if (!(error instanceof GitHostError)) return new GitCredentialRefusal('internal');
  switch (error.kind) {
    case 'not_configured':
    case 'forbidden':
      return new GitCredentialRefusal(error.kind);
    case 'not_found':
      return new GitCredentialRefusal('repository_unavailable');
    case 'rate_limited':
      return new GitCredentialRefusal('rate_limited', error.retryAt);
    case 'unauthorized':
    case 'validation':
    case 'server':
    case 'transport':
    case 'timeout':
      return new GitCredentialRefusal('host_unavailable');
  }
}

/** What a request needs once it is allowed: where to record it and what to ask. */
interface PreparedIssuance {
  /** Id of the row written in `git_credential_issuances`. */
  issuanceId: string;
  /** Repository of the session row, on the git host. */
  repository: { owner: string; name: string };
  /** Access to the repository's content. */
  access: 'read' | 'write';
}

/**
 * Issues short-lived git credentials to sandboxes: the server side of
 * `POST /api/runner/sessions/:id/git-credential`.
 *
 * @remarks
 * Every rule is enforced here, never by the runner:
 * - the session must be attached to the sandbox of the runner token;
 * - `decideGitCredential` says whether it may have a credential and with
 *   which access (read to fetch; write to push, for a worker with a branch);
 * - the credential is for the repository of the session row, and only when
 *   that URL is on the server's git host (`GitHostProvider.repositoryOf`):
 *   git sends a credential to the host of the URL it asked about;
 * - it carries one permission, on the repository's content, nothing else;
 * - it is the session's own: asked `exclusive`, so the git host client
 *   neither caches it nor hands it to anyone else;
 * - a row is written in `git_credential_issuances` before the git host is
 *   asked, and the rows of the session are its rate limit, so both hold
 *   across restarts and server instances;
 * - the token is registered for redaction, and is neither written to
 *   Postgres nor logged: it leaves the server in the answer only. (The
 *   redaction registry holds its value in memory, to replace it by
 *   `[redacted]`, until a day after it expires; a server that restarts has
 *   lost it, and then redacts the token by its format, see `SecretFormat`.)
 *
 * Ending a session ends issuance at once (`session_closed`). The tokens it
 * already received are not revoked: nothing records which tokens a session
 * received. They stop working when they expire (an hour on GitHub).
 */
@Injectable()
export class GitCredentialsService {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(GIT_HOST_PROVIDER) private readonly gitHost: GitHostProvider,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('git-credentials');
  }

  /**
   * Answers a runner's credential request.
   *
   * @param sandboxId - Sandbox of the runner token (authenticated).
   * @param sessionId - Session git works for, as the request names it.
   * @param request - The request; `repoUrl` is only compared, never used.
   * @returns The credential, valid for more than a minute.
   * @throws GitCredentialRefusal with the code to answer.
   */
  async issue(
    sandboxId: string,
    sessionId: string,
    request: GitCredentialRequest,
  ): Promise<GitCredentialResponse> {
    const fields = {
      requestId: request.requestId,
      sandboxId,
      sessionId,
      operation: request.operation,
      fresh: request.fresh,
    };
    let prepared: PreparedIssuance;
    try {
      prepared = await this.prepare(sandboxId, sessionId, request);
    } catch (error) {
      if (!(error instanceof GitCredentialRefusal)) throw error;
      this.logger.warn('git credential refused', { ...fields, code: error.code });
      throw error;
    }
    const repository = `${prepared.repository.owner}/${prepared.repository.name}`;
    let answer: GitCredentialResponse;
    try {
      const credential = await this.gitHost.issueRepositoryCredential({
        repository: prepared.repository,
        permissions: { contents: prepared.access },
        fresh: request.fresh,
        exclusive: true,
        signal: AbortSignal.timeout(GIT_CREDENTIAL_ISSUE_TIMEOUT_MS),
      });
      // Before anything else can see it. The provider registers it too: a
      // provider that forgot would otherwise leave it readable in events.
      secrets.addExpiring(credential.token, credential.expiresAt);
      answer = this.checked(request.requestId, credential, prepared.access);
    } catch (error) {
      const refusal = error instanceof GitCredentialRefusal ? error : refusalOfGitHostError(error);
      this.logger.warn('git credential not issued', {
        ...fields,
        repository,
        code: refusal.code,
        reason: error instanceof Error ? error.message : 'unknown error',
      });
      // The row already says a request was made; if its outcome cannot be
      // written it stays `pending`, and the runner still gets its answer.
      await this.settle(prepared.issuanceId, { outcome: 'failed', errorCode: refusal.code }).catch(
        (failure: unknown) => {
          this.logger.error('git credential record not completed', {
            ...fields,
            error: failure instanceof Error ? failure.message : 'unknown error',
          });
        },
      );
      throw refusal;
    }
    // Recorded before it is handed out: a token whose record could not be
    // completed is not answered (it is never used and expires).
    await this.settle(prepared.issuanceId, { outcome: 'issued', expiresAt: answer.expiresAt });
    this.logger.info('git credential issued', {
      ...fields,
      repository,
      access: prepared.access,
      expiresAt: answer.expiresAt,
    });
    return answer;
  }

  /**
   * Decides whether the request is served, applies the rate limits and
   * records the request, in one transaction.
   *
   * @param sandboxId - Sandbox of the runner token.
   * @param sessionId - Session named by the request.
   * @param request - The request.
   * @returns What to ask the git host, and the row that records it.
   * @throws GitCredentialRefusal when the request is not served; nothing is
   *   recorded then.
   */
  private prepare(
    sandboxId: string,
    sessionId: string,
    request: GitCredentialRequest,
  ): Promise<PreparedIssuance> {
    return this.db.transaction().execute(async (tx) => {
      const session = await tx
        .selectFrom('sessions')
        .select(['id', 'owner_id', 'project_id', 'status', 'role', 'repo_url', 'branch'])
        .where('id', '=', sessionId)
        .where('sandbox_id', '=', sandboxId)
        .executeTakeFirst();
      // One answer for "no such session" and "another sandbox's session".
      if (session === undefined) throw new GitCredentialRefusal('not_found');
      const decision = decideGitCredential(
        {
          status: session.status,
          role: session.role,
          repoUrl: session.repo_url,
          branch: session.branch,
        },
        request,
      );
      if (!decision.allowed) throw new GitCredentialRefusal(decision.code);
      // The repository of the session row, and only on the server's own git
      // host: never what the request names.
      const repository =
        session.repo_url === null ? null : this.gitHost.repositoryOf(session.repo_url);
      if (repository === null) throw new GitCredentialRefusal('not_configured');

      // One request of a session at a time: the counts below and the row
      // inserted after them cannot interleave with another request's.
      await sql`select pg_advisory_xact_lock(hashtextextended(${`orch.git_credential.${session.id}`}, 0))`.execute(
        tx,
      );
      if (request.fresh) {
        const last = await tx
          .selectFrom('git_credential_issuances')
          .select('created_at')
          .where('session_id', '=', session.id)
          .where('operation', '=', request.operation)
          .where('fresh', '=', true)
          // A failed one may be asked again: the session limit bounds those.
          .where('outcome', '!=', 'failed')
          .where('created_at', '>', ago(GIT_CREDENTIAL_FRESH_INTERVAL_MS))
          .orderBy('created_at', 'desc')
          .limit(1)
          .executeTakeFirst();
        if (last !== undefined) {
          throw new GitCredentialRefusal(
            'rate_limited',
            new Date(last.created_at.getTime() + GIT_CREDENTIAL_FRESH_INTERVAL_MS),
          );
        }
      }
      const recent = await tx
        .selectFrom('git_credential_issuances')
        .select((eb) => [
          eb.fn.countAll<string>().as('count'),
          eb.fn.min('created_at').as('oldest'),
        ])
        .where('session_id', '=', session.id)
        .where('created_at', '>', ago(GIT_CREDENTIAL_RATE_WINDOW_MS))
        .executeTakeFirstOrThrow();
      if (Number(recent.count) >= GIT_CREDENTIAL_RATE_LIMIT) {
        // When the oldest request of the window leaves it. There is one:
        // the count is not zero.
        throw new GitCredentialRefusal(
          'rate_limited',
          new Date(new Date(recent.oldest).getTime() + GIT_CREDENTIAL_RATE_WINDOW_MS),
        );
      }

      const issuanceId = randomUUID();
      await tx
        .insertInto('git_credential_issuances')
        .values({
          id: issuanceId,
          request_id: request.requestId,
          session_id: session.id,
          sandbox_id: sandboxId,
          owner_id: session.owner_id,
          project_id: session.project_id,
          git_host: this.gitHost.name,
          repository: `${repository.owner}/${repository.name}`,
          operation: request.operation,
          access: decision.access,
          fresh: request.fresh,
          error_code: null,
          token_expires_at: null,
          completed_at: null,
        })
        .execute();
      return { issuanceId, repository, access: decision.access };
    });
  }

  /**
   * Checks what the git host issued before it leaves the server.
   *
   * @param requestId - The request's correlation id.
   * @param credential - The credential of the git host client.
   * @param access - Access that was asked.
   * @returns The answer of the route.
   * @throws GitCredentialRefusal `internal` when the credential carries
   *   anything but the access asked on the repository's content, and
   *   `host_unavailable` when it cannot be used (a token git's helper
   *   protocol or the redactor cannot take, or one that expires within the
   *   minute).
   */
  private checked(
    requestId: string,
    credential: RepositoryCredential,
    access: 'read' | 'write',
  ): GitCredentialResponse {
    const granted = Object.entries(credential.permissions).filter(
      ([, level]) => level !== undefined,
    );
    if (granted.length !== 1 || credential.permissions.contents !== access) {
      throw new GitCredentialRefusal('internal');
    }
    const expiry = credential.expiresAt.getTime();
    // More than the margin at which a runner stops using a credential, or
    // it would ask again at once.
    if (Number.isNaN(expiry) || expiry - Date.now() <= GIT_CREDENTIAL_MIN_VALIDITY_MS) {
      throw new GitCredentialRefusal('host_unavailable');
    }
    const answer = GitCredentialResponseSchema.safeParse({
      requestId,
      username: credential.username,
      token: credential.token,
      expiresAt: credential.expiresAt.toISOString(),
    });
    if (!answer.success) throw new GitCredentialRefusal('host_unavailable');
    return answer.data;
  }

  /**
   * Completes the record of a request once the git host answered.
   *
   * @param issuanceId - Row written by {@link GitCredentialsService.prepare}.
   * @param result - How the request ended.
   */
  private async settle(
    issuanceId: string,
    result:
      | { outcome: 'issued'; expiresAt: string }
      | { outcome: 'failed'; errorCode: GitCredentialErrorCode },
  ): Promise<void> {
    await this.db
      .updateTable('git_credential_issuances')
      .set({
        outcome: result.outcome,
        error_code: result.outcome === 'failed' ? result.errorCode : null,
        token_expires_at: result.outcome === 'issued' ? result.expiresAt : null,
        completed_at: sql<Date>`now()`,
      })
      .where('id', '=', issuanceId)
      .execute();
  }
}

/**
 * A point in the past on the database's clock.
 *
 * @param ms - How long ago, in milliseconds.
 * @returns The SQL expression.
 */
function ago(ms: number) {
  return sql<Date>`now() - make_interval(secs => ${ms / 1000})`;
}
