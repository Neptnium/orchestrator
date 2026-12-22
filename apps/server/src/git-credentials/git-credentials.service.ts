import { hasAcceptedHandoff, openHandoff } from '../sessions/handoff/fence.js';
import { OrganizationPoliciesService } from '../organizations/organization-policies.service.js';
import { workerReviewRefusal } from '../organizations/review-policy.js';
import { projectReferenceMembership } from '../organizations/resource-membership.js';
import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  decideGitCredential,
  exactGrantPattern,
  GIT_CREDENTIAL_FRESH_INTERVAL_MS,
  GIT_CREDENTIAL_MIN_VALIDITY_MS,
  ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
  type GitCredentialError,
  type GitCredentialErrorCode,
  type GitCredentialRequest,
  type GitCredentialResponse,
  GitCredentialResponseSchema,
  grantableRepositoryAccess,
  hasSourceControlCapability,
  isTerminalSessionStatus,
  type ProjectRepository,
  pushCredentialFailureScope,
  sameRepository,
} from '@app/protocol';
import { sql } from 'kysely';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { hashToken } from '../common/crypto.js';
import { secrets } from '../common/secrets.js';
import { DATABASE, type Db, type Tx } from '../db/database.js';
import { environmentConnectionImported } from '../source-control/environment-connection.js';
import { Metrics } from '../observability/metrics.js';
import { grantRefusal, type RunnerGrant } from '../sandboxes/runner-tokens.js';
import {
  GitHostError,
  type ProviderTokenRef,
  type RepositoryCredential,
} from '../git-host/git-host-provider.js';
import {
  grantableConnection,
  lockGrantScope,
  repositoryIsGranted,
} from '../organizations/repository-grant-store.js';
import { isPushRefused, recordPushRefusal } from '../source-control/push-refusals.js';
import {
  SANDBOX_TOKEN_REVOCATIONS,
  type SandboxTokenRevocations,
} from '../source-control/sandbox-token-revocations.js';
import {
  CanonicalRepositoryNotGranted,
  rankRecords,
  SourceControlRegistry,
  type SourceControlServing,
} from '../source-control/source-control-registry.js';
import { SourceControlSecrets } from '../source-control/source-control-secrets.js';

/**
 * Most credentials the server asks of one connection for a session's repository within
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

/** Longest lifetime that a runner may be offered, in milliseconds. */
const MAX_GIT_CREDENTIAL_LIFETIME_MS = 60 * 60 * 1000;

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
  /** Optional actionable reason for a credential unavailable to the session. */
  readonly reason: GitCredentialError['reason'];

  /**
   * Creates the refusal.
   *
   * @param code - Error code of the answer.
   * @param retryAt - Earliest time to ask again, for `rate_limited`.
   * @param message - Optional safe policy refusal detail.
   * @param reason - Optional reason for an unavailable credential.
   */
  constructor(
    code: GitCredentialErrorCode,
    retryAt: Date | null = null,
    message = MESSAGES[code],
    reason?: GitCredentialError['reason'],
  ) {
    super(message);
    this.name = 'GitCredentialRefusal';
    this.code = code;
    this.retryAt = retryAt;
    this.reason = reason;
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
  if (error instanceof CanonicalRepositoryNotGranted)
    return new GitCredentialRefusal('not_configured', null, undefined, 'grant_missing');
  if (error.notInstalled)
    return new GitCredentialRefusal(
      'repository_unavailable',
      null,
      undefined,
      'github_app_not_installed',
    );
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
  /** The session the credential is for. */
  sessionId: string;
  /** Organization whose grants authorize the credential. */
  organizationId: string;
  /** Repository of the session row, as the first serving connection names it. */
  repository: { owner: string; name: string };
  /** The selected checkout's default branch, if snapshotted. */
  defaultBranch: string | null;
  /** Access to the repository's content `decideGitCredential` allowed. */
  access: 'read' | 'write';
  /** The connections that may serve the repository, best first (never empty). */
  servings: SourceControlServing[];
}

function requestedRepository(
  session: { repo_url: string | null; repository_snapshot: ProjectRepository[] | null },
  repositoryId: string | undefined,
): { url: string | null; connectionId: string | null; defaultBranch: string | null } | null {
  const repositories = session.repository_snapshot ?? [];
  const selected =
    repositoryId === undefined
      ? repositories.find(({ primary }) => primary)
      : repositories.find(({ id }) => id === repositoryId);
  if (selected === undefined) {
    return repositoryId === undefined
      ? { url: session.repo_url, connectionId: null, defaultBranch: null }
      : null;
  }
  return {
    url: selected.repoUrl,
    connectionId: selected.connectionId,
    defaultBranch: selected.defaultBranch,
  };
}

/** A credential and the access it carries, from one connection. */
interface IssuedCredential {
  credential: RepositoryCredential;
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
 * - the credential is for the repository of the session's project, and only from
 *   a source control connection on that URL's host
 *   (`SourceControlRegistry.forRepository`): git sends a credential to the
 *   host of the URL it asked about. The next connection of the host is
 *   tried only when the first is not installed on the repository;
 * - its access is capped by what the connection declares
 *   (`grantableRepositoryAccess`), and a refused push credential is
 *   answered with a read credential, the refusal being remembered for the
 *   repository for an hour when it concerns the repository;
 * - it carries one permission, on the repository's content, nothing else;
 * - it is the session's own: asked `exclusive`, so the git host client
 *   neither caches it nor hands it to anyone else;
 * - a row is written in `git_credential_issuances` before the git host is
 *   asked, and the rows of the session are its rate limit, so both hold
 *   across restarts and server instances;
 * - the token is registered for redaction. Its hash is stored in the ledger
 *   and GitHub's revocation bearer is sealed separately. (The
 *   redaction registry holds its value in memory, to replace it by
 *   `[redacted]`, until a day after it expires; a server that restarts has
 *   lost it, and then redacts the token by its format, see `SecretFormat`.)
 *
 * Ending a session ends issuance at once (`session_closed`). The revocation
 * worker uses GitLab's token IDs or GitHub's sealed bearer to revoke access.
 */
@Injectable()
export class GitCredentialsService {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(SourceControlRegistry) private readonly registry: SourceControlRegistry,
    @Inject(SourceControlSecrets) private readonly storage: SourceControlSecrets,
    @Inject(OrganizationPoliciesService) private readonly policies: OrganizationPoliciesService,
    @Inject(SANDBOX_TOKEN_REVOCATIONS) private readonly revocations: SandboxTokenRevocations,
    @Inject(LOGGER) logger: JsonLogger,
    @Inject(Metrics) private readonly metrics: Metrics,
  ) {
    this.logger = logger.child('git-credentials');
  }

  /**
   * Answers a runner's credential request, and counts its outcome
   * (`orch_git_credential_issuances_total`).
   *
   * @param runner - The authenticated runner grant for this sandbox generation.
   * @param sessionId - Session git works for, as the request names it.
   * @param request - The request; `repoUrl` is only compared, never used.
   * @returns The credential, valid for more than a minute.
   * @throws GitCredentialRefusal with the code to answer.
   */
  async issue(
    runner: RunnerGrant,
    sessionId: string,
    request: GitCredentialRequest,
  ): Promise<GitCredentialResponse> {
    const { operation } = request;
    try {
      const answer = await this.answer(runner, sessionId, request);
      this.metrics.gitCredentialIssuances.inc({ operation, outcome: 'issued' });
      return answer;
    } catch (error) {
      const outcome = error instanceof GitCredentialRefusal ? error.code : 'internal';
      this.metrics.gitCredentialIssuances.inc({ operation, outcome });
      throw error;
    }
  }

  private async answer(
    runner: RunnerGrant,
    sessionId: string,
    request: GitCredentialRequest,
  ): Promise<GitCredentialResponse> {
    const fields = {
      requestId: request.requestId,
      sandboxId: runner.sandboxId,
      sessionId,
      operation: request.operation,
      fresh: request.fresh,
    };
    let prepared: PreparedIssuance;
    try {
      prepared = await this.prepare(runner, sessionId, request);
    } catch (error) {
      if (!(error instanceof GitCredentialRefusal)) throw error;
      this.logger.warn('git credential refused', { ...fields, code: error.code });
      throw error;
    }
    const repository = `${prepared.repository.owner}/${prepared.repository.name}`;
    let served: IssuedCredential & { connectionId: string; identity: string | null };
    try {
      const issued = await this.issueFromConnections(prepared, request, fields);
      // Before anything else can see it. The provider registers it too: a
      // provider that forgot would otherwise leave it readable in events.
      secrets.addExpiring(issued.credential.token, issued.credential.expiresAt);
      served = issued;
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
      await settleIssuance(this.db, this.revocations, prepared.issuanceId, {
        outcome: 'failed',
        errorCode: refusal.code,
      }).catch((failure: unknown) => {
        this.logger.error('git credential record not completed', {
          ...fields,
          error: failure instanceof Error ? failure.message : 'unknown error',
        });
      });
      throw refusal;
    }
    let answer: GitCredentialResponse;
    try {
      answer = this.checked(request.requestId, served.credential, served.access, request.cli);
    } catch (error) {
      const refusal = error instanceof GitCredentialRefusal ? error : refusalOfGitHostError(error);
      await this.db.transaction().execute(async (tx) => {
        await settleIn(tx, this.revocations, prepared.issuanceId, {
          outcome: 'failed',
          errorCode: refusal.code,
        });
        await this.revocations.recordIssued(tx, {
          issuanceId: prepared.issuanceId,
          credential: served.credential,
          connectionId: served.connectionId,
        });
        await this.revocations.revokeIssuedNow(tx, prepared.issuanceId);
      });
      throw refusal;
    }
    // Recorded before it is handed out: a token whose record could not be
    // completed is not answered (it is never used and expires).
    const handed = await settleIssuance(this.db, this.revocations, prepared.issuanceId, {
      outcome: 'issued',
      expiresAt: answer.expiresAt,
      connectionId: served.connectionId,
      sessionId: prepared.sessionId,
      access: served.access,
      credential: served.credential,
      runner,
      grant: {
        organizationId: prepared.organizationId,
        identity: served.identity,
        registry: this.registry,
      },
    });
    if (handed !== 'handed') {
      // Its connection was removed, or its session ended, while the provider
      // issued it, or it was invalidated before settlement. Any token the
      // provider can revoke by id is queued for cleanup. A rotation or
      // other invalidation gets a transient answer so git can ask again.
      this.logger.warn('git credential not handed out', {
        ...fields,
        repository,
        connectionId: served.connectionId,
        reason: handed,
      });
      const code: Record<typeof handed, GitCredentialErrorCode> = {
        hidden: 'not_found',
        ended: 'session_closed',
        invalidated: 'host_unavailable',
        removed: 'not_configured',
        ungranted: 'not_configured',
        superseded: 'host_unavailable',
        busy: 'host_unavailable',
      };
      const reason =
        handed === 'ungranted'
          ? 'grant_missing'
          : handed === 'removed'
            ? 'connection_missing'
            : undefined;
      throw new GitCredentialRefusal(code[handed], null, undefined, reason);
    }
    this.logger.info('git credential issued', {
      ...fields,
      repository,
      connectionId: served.connectionId,
      access: served.access,
      expiresAt: answer.expiresAt,
    });
    return answer;
  }

  /**
   * Asks the connections that serve the repository for a credential, the
   * first one first, and the next one only when the first is not installed
   * on the repository.
   *
   * @param prepared - The allowed request and its connections.
   * @param request - The runner's request.
   * @param fields - Log fields of the request.
   * @returns The credential, its access and the connection that issued it.
   * @throws GitCredentialRefusal `not_configured` when the connection
   *   declares no credential; GitHostError as the connection answered (the
   *   first refusal when every one is not installed).
   */
  private async issueFromConnections(
    prepared: PreparedIssuance,
    request: GitCredentialRequest,
    fields: Record<string, unknown>,
  ): Promise<IssuedCredential & { connectionId: string; identity: string | null }> {
    let first: GitHostError | null = null;
    for (const serving of prepared.servings) {
      try {
        const issued = await this.issueFrom(
          serving,
          prepared.sessionId,
          prepared.organizationId,
          prepared.issuanceId,
          prepared.access,
          prepared.defaultBranch,
          request,
          fields,
        );
        const { id, identity } = grantableConnection(serving.provider.connection);
        return { ...issued, connectionId: id, identity };
      } catch (error) {
        if (!(error instanceof GitHostError) || !error.notInstalled) throw error;
        first ??= error;
      }
    }
    throw first ?? new GitCredentialRefusal('not_configured');
  }

  /**
   * Asks one connection for a credential, within what it declares.
   *
   * @remarks
   * `write` needs `repository_push` and no active refusal for the
   * repository; otherwise the credential is a read one
   * (`grantableRepositoryAccess`). When the provider refuses a push
   * credential (`pushCredentialFailureScope`), the same request is answered
   * with a read credential; a refusal of the repository is recorded for an
   * hour. "Not installed" is never a refusal: the caller tries the next
   * connection.
   *
   * A write credential is asked through
   * {@link SandboxTokenRevocations.issueExclusive}: one at a time per
   * session, with the session's token to rotate on a provider that rotates
   * (GitLab).
   *
   * @param serving - The connection and the repository on it.
   * @param sessionId - The session the credential is for.
   * @param organizationId - The organization granting access.
   * @param issuanceId - The request's row of `git_credential_issuances`.
   * @param asked - The access `decideGitCredential` allowed.
   * @param defaultBranch - Default branch of the selected repository snapshot.
   * @param request - The runner's request.
   * @param fields - Log fields of the request.
   * @returns The credential and its access.
   * @throws GitCredentialRefusal `not_configured` when the connection
   *   declares no credential; GitHostError as the provider answered.
   */
  private async issueFrom(
    serving: SourceControlServing,
    sessionId: string,
    organizationId: string,
    issuanceId: string,
    asked: 'read' | 'write',
    defaultBranch: string | null,
    request: GitCredentialRequest,
    fields: Record<string, unknown>,
  ): Promise<IssuedCredential> {
    const { provider } = serving;
    if (provider.provider === 'github' && !this.storage.available) {
      throw new GitCredentialRefusal(
        'not_configured',
        null,
        'GitHub sandbox credentials require ORCH_ENVIRONMENT_KEY for revocation',
      );
    }
    const repository = { owner: serving.repository.owner, name: serving.repository.name };
    const pushRefused =
      (asked === 'write' || request.cli === 'gitlab') &&
      (await isPushRefused(this.db, provider.connectionId, repository));
    const access = grantableRepositoryAccess(asked, provider, { pushRefused });
    const credentials = provider.credentials;
    if (access === null || credentials === null) throw new GitCredentialRefusal('not_configured');
    if (request.cli === 'gitlab' && (pushRefused || !provider.has('repository_push')))
      throw new GitCredentialRefusal(
        'not_configured',
        null,
        'This GitLab connection cannot issue confined project API credentials',
      );
    const { found, assertCovered } = await this.registry.resolveGranted(serving, organizationId);
    const canonical = { owner: found.owner, name: found.name, id: found.id };
    const ask = (
      level: 'read' | 'write',
      rotate: ProviderTokenRef | null = null,
      signal: AbortSignal = AbortSignal.timeout(GIT_CREDENTIAL_ISSUE_TIMEOUT_MS),
    ): Promise<RepositoryCredential> =>
      credentials.issueRepositoryCredential({
        repository: canonical,
        authorizeRepository: assertCovered,
        permissions: {
          contents: level,
          ...(request.cli === 'github' ? { pullRequests: 'read' } : {}),
        },
        ...(request.cli === 'gitlab' ? { gitLabReadApi: true } : {}),
        fresh: request.fresh,
        exclusive: true,
        signal,
        ...(rotate === null ? {} : { rotate }),
      });
    try {
      if (access === 'read' && request.cli !== 'gitlab')
        return { credential: await ask('read'), access };
      // One deadline for the waits (a slot, as a bounded number of issuances
      // hold a database connection at once, and the session's lock) and for
      // the provider's answer.
      const deadline = Date.now() + GIT_CREDENTIAL_ISSUE_TIMEOUT_MS;
      const signal = () => AbortSignal.timeout(Math.max(1, deadline - Date.now()));
      if (access === 'write') {
        const baseBranch =
          defaultBranch ??
          (
            await this.db
              .selectFrom('sessions')
              .innerJoin('projects', 'projects.id', 'sessions.project_id')
              .select('projects.default_branch')
              .where('sessions.id', '=', sessionId)
              .executeTakeFirstOrThrow()
          ).default_branch;
        const layers = await this.policies.layers(this.db, organizationId);
        const refusal = await workerReviewRefusal(
          layers,
          provider,
          canonical,
          baseBranch,
          signal(),
        );
        if (refusal !== null) throw new GitCredentialRefusal('forbidden', null, refusal);
      }
      return await this.revocations.issueExclusive(
        {
          sessionId,
          connectionId: provider.connectionId,
          issuanceId,
          deadline,
          providerProjectId: found.id,
          operation: request.operation,
        },
        async (rotate) => ({
          credential: await ask(access, rotate, signal()),
          access,
        }),
      );
    } catch (error) {
      if (access !== 'write' || !(error instanceof GitHostError) || error.notInstalled) throw error;
      const scope = pushCredentialFailureScope(error.kind);
      if (scope === null || !hasSourceControlCapability(provider, 'repository_fetch')) throw error;
      const message = secrets.redact(error.message);
      if (scope === 'repository') {
        await recordPushRefusal(this.db, {
          connectionId: provider.connectionId,
          repository,
          reason: error.kind,
          message,
        });
      }
      this.logger.warn('push credential refused; answering with read access', {
        ...fields,
        connectionId: provider.connectionId,
        repository: `${repository.owner}/${repository.name}`,
        kind: error.kind,
        scope,
        reason: message,
      });
      return { credential: await ask('read'), access: 'read' };
    }
  }

  /**
   * Decides whether the request is served, applies the rate limits and
   * records the request, in one transaction.
   *
   * @param runner - The authenticated runner grant for this sandbox generation.
   * @param sessionId - Session named by the request.
   * @param request - The request.
   * @returns What to ask the git host, and the row that records it.
   * @throws GitCredentialRefusal when the request is not served; nothing is
   *   recorded then.
   */
  private async prepare(
    runner: RunnerGrant,
    sessionId: string,
    request: GitCredentialRequest,
  ): Promise<PreparedIssuance> {
    // The connections are read before the transaction: reading them inside
    // it would hold one pooled connection while waiting for another, and a
    // burst of requests could exhaust the pool. The transaction rechecks the
    // session's repository and its project membership before using the ranking.
    const { sandboxId } = runner;
    const known = await this.db
      .selectFrom('sessions')
      .leftJoin('projects', 'projects.id', 'sessions.project_id')
      .select([
        'sessions.owner_id',
        'sessions.repo_url',
        'sessions.repository_snapshot',
        'projects.organization_id',
        'sessions.project_id',
      ])
      .where('sessions.id', '=', sessionId)
      .where('sessions.sandbox_id', '=', sandboxId)
      .where((eb) =>
        projectReferenceMembership(eb.ref('sessions.owner_id'), eb.ref('sessions.project_id')),
      )
      .executeTakeFirst();
    const handedOff = await hasAcceptedHandoff(this.db, sessionId);
    const checkout = known === undefined ? null : requestedRepository(known, request.repositoryId);
    const servings =
      known === undefined ||
      checkout?.url == null ||
      (!handedOff &&
        request.repositoryId !== undefined &&
        checkout.connectionId === null &&
        (known.repository_snapshot?.length ?? 0) > 1) ||
      !sameRepository(checkout.url, request.repoUrl)
        ? []
        : (
            await this.registry.forRepository(checkout.url, known.organization_id, request.cli)
          ).filter(({ provider }) =>
            handedOff
              ? provider.connection.createdBy === known.owner_id
              : checkout.connectionId === null || provider.connectionId === checkout.connectionId,
          );
    return this.db.transaction().execute(async (tx) => {
      if (known?.organization_id != null) {
        // The visibility and organization-member writers lock this row before
        // invalidating credentials. They either see our issuance or we see
        // the new access before admitting it.
        await tx
          .selectFrom('organizations')
          .select('id')
          .where('id', '=', known.organization_id)
          .forShare()
          .executeTakeFirst();
      }
      const refusal = await lockRunnerSandbox(tx, runner);
      if (refusal !== null) throw new GitCredentialRefusal(refusal);
      const session = await tx
        .selectFrom('sessions')
        .leftJoin('projects', 'projects.id', 'sessions.project_id')
        .select([
          'sessions.id',
          'sessions.owner_id',
          'sessions.project_id',
          'sessions.status',
          'sessions.role',
          'sessions.branch',
          'sessions.repo_url',
          'sessions.repository_snapshot',
          'projects.organization_id',
        ])
        .where('sessions.id', '=', sessionId)
        .where('sessions.sandbox_id', '=', sandboxId)
        .where((eb) =>
          projectReferenceMembership(eb.ref('sessions.owner_id'), eb.ref('sessions.project_id')),
        )
        .forShare('sessions')
        .executeTakeFirst();
      // One answer for "no such session" and "another sandbox's session".
      if (session === undefined) throw new GitCredentialRefusal('not_found');
      if (await openHandoff(tx, sessionId)) throw new GitCredentialRefusal('forbidden');
      if (
        session.owner_id !== known?.owner_id ||
        handedOff !== (await hasAcceptedHandoff(tx, sessionId))
      )
        throw new GitCredentialRefusal('forbidden');
      if (session.project_id === null) throw new GitCredentialRefusal('not_configured');
      const current = requestedRepository(session, request.repositoryId);
      const decision = decideGitCredential(
        {
          status: session.status,
          role: session.role,
          repoUrl: current?.url ?? null,
          branch: session.branch,
        },
        request,
      );
      if (!decision.allowed) throw new GitCredentialRefusal(decision.code);
      if (request.cli !== undefined && request.operation !== 'fetch')
        throw new GitCredentialRefusal('forbidden');
      // Serve the repository snapshotted by the session through a connection on that host.
      if (
        session.project_id !== known.project_id ||
        current?.url !== checkout?.url ||
        current?.connectionId !== checkout?.connectionId ||
        session.organization_id !== known.organization_id ||
        session.organization_id === null ||
        current?.url == null
      )
        throw new GitCredentialRefusal('not_configured');
      const head = servings[0];
      if (head === undefined) {
        if (
          request.repositoryId !== undefined &&
          current.connectionId === null &&
          (session.repository_snapshot?.length ?? 0) > 1
        )
          throw new GitCredentialRefusal('not_configured', null, undefined, 'connection_missing');
        const records = rankRecords(current.url, await this.registry.connections(tx)).filter(
          ({ record }) =>
            (current.connectionId === null || current.connectionId === record.id) &&
            (request.cli === undefined || request.cli === record.provider),
        );
        let reason: GitCredentialError['reason'] = 'grant_missing';
        if (records.length === 0) reason = 'connection_missing';
        else if (
          records.every(
            ({ record, coverage }) =>
              record.provider === 'github' &&
              (record.statusReason === 'install_required' ||
                (record.status === 'connected' && coverage === 'none')),
          )
        )
          reason = 'github_app_not_installed';
        throw new GitCredentialRefusal('not_configured', null, undefined, reason);
      }
      const repository = { owner: head.repository.owner, name: head.repository.name };
      const repositoryName = `${repository.owner}/${repository.name}`;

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
          .where('repository', '=', repositoryName)
          .where('connection_id', '=', head.provider.connectionId)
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
        .where('repository', '=', repositoryName)
        .where('connection_id', '=', head.provider.connectionId)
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
          organization_id: session.organization_id,
          git_host: head.provider.provider,
          connection_id: head.provider.connectionId,
          repository: repositoryName,
          operation: request.operation,
          access: decision.access,
          fresh: request.fresh,
          error_code: null,
          token_expires_at: null,
          completed_at: null,
        })
        .execute();
      return {
        issuanceId,
        sessionId: session.id,
        organizationId: session.organization_id,
        repository,
        defaultBranch: current.defaultBranch,
        access: decision.access,
        servings,
      };
    });
  }

  /**
   * Checks what the git host issued before it leaves the server.
   *
   * @param requestId - The request's correlation id.
   * @param credential - The credential of the git host client.
   * @param access - Access that was asked.
   * @param cli - CLI given read-only API access, if any.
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
    cli: GitCredentialRequest['cli'],
  ): GitCredentialResponse {
    const granted = Object.entries(credential.permissions).filter(
      ([, level]) => level !== undefined,
    );
    const githubCli = cli === 'github';
    if (
      granted.length !== (githubCli ? 2 : 1) ||
      credential.permissions.contents !== access ||
      (githubCli && credential.permissions.pullRequests !== 'read')
    ) {
      throw new GitCredentialRefusal('internal');
    }
    const expiry = credential.expiresAt.getTime();
    const now = Date.now();
    // More than the margin at which a runner stops using a credential, or
    // it would ask again at once.
    const remaining = expiry - now;
    const providerToken = credential.providerToken;
    if (
      !Number.isFinite(remaining) ||
      remaining <= GIT_CREDENTIAL_MIN_VALIDITY_MS ||
      (providerToken?.kind === 'deploy_token' && providerToken.expiresAt.getTime() > expiry)
    ) {
      throw new GitCredentialRefusal('host_unavailable');
    }
    const answer = GitCredentialResponseSchema.safeParse({
      requestId,
      username: credential.username,
      token: credential.token,
      expiresAt: new Date(Math.min(expiry, now + MAX_GIT_CREDENTIAL_LIFETIME_MS)).toISOString(),
    });
    if (!answer.success) throw new GitCredentialRefusal('host_unavailable');
    return answer.data;
  }
}

/** How long the settlement of a push credential waits for the session's token lock, in milliseconds. */
export const GIT_CREDENTIAL_SETTLE_TIMEOUT_MS = 5000;

/** What the settlement of an issued credential decided. */
export type IssuanceSettlement =
  'handed' | 'removed' | 'ended' | 'superseded' | 'busy' | 'ungranted' | 'hidden' | 'invalidated';

/** How a credential request ended, as {@link settleIssuance} records it. */
export type IssuanceResult =
  | {
      outcome: 'issued';
      expiresAt: string;
      connectionId: string;
      sessionId: string;
      access: 'read' | 'write';
      credential: RepositoryCredential;
      runner?: RunnerGrant;
      grant?: { organizationId: string; identity: string | null; registry: SourceControlRegistry };
    }
  | { outcome: 'failed'; errorCode: GitCredentialErrorCode };

/**
 * Completes the record of a credential request once the git host answered.
 *
 * @remarks
 * A push credential is settled under the session's token lock
 * ({@link SandboxTokenRevocations.withSessionLock}), the lock its rotations
 * hold from the provider's call to their bookkeeping: a newer request that
 * is rotating this token right now finishes first, and this one then sees
 * its row settled. When the lock is not free within
 * {@link GIT_CREDENTIAL_SETTLE_TIMEOUT_MS}, the request is recorded as failed
 * and its token revoked at once (`busy`).
 *
 * Then, for an issued credential, in one transaction:
 * - the serving connection's row and the session's row are share-locked.
 *   A removal of the connection, or the session's end (both update their
 *   row), either committed before, and the token is not handed out, or
 *   waits for this transaction and then finds the token recorded among the
 *   outstanding ones. The environment's App has no row and is never removed;
 * - the runner generation, project membership and any lifecycle revocation
 *   recorded after admission are rechecked before delivery;
 * - the issuance's own row is locked: a newer request of the session that
 *   rotated this token settled it, and the token is not handed out;
 * - its provider token is recorded and its revocation scheduled
 *   ({@link SandboxTokenRevocations.recordIssued}), handed out or not: the
 *   provider issued it. One that is not handed out is revoked at once.
 *
 * @param db - Database.
 * @param revocations - The life of revocable sandbox tokens.
 * @param issuanceId - The request's row of `git_credential_issuances`.
 * @param result - How the request ended; an issued credential also names
 *   the connection that issued it, its session, the access it carries and
 *   the credential.
 * @returns `handed` (or a failure recorded); for an issued credential that
 *   is not handed out: `removed` (its connection was removed meanwhile),
 *   `ended` (its session ended meanwhile), `superseded` (a newer request of
 *   the session rotated it), `busy` (the session's lock was not free in time),
 *   `ungranted` (the repository grant ended), `hidden` (project access ended)
 *   or `invalidated` (a lifecycle change invalidated the request).
 */
export async function settleIssuance(
  db: Db,
  revocations: SandboxTokenRevocations,
  issuanceId: string,
  result: IssuanceResult,
): Promise<IssuanceSettlement> {
  if (
    result.outcome !== 'issued' ||
    (result.access !== 'write' && result.credential.providerToken?.kind !== 'project_access_token')
  ) {
    return db.transaction().execute((tx) => settleIn(tx, revocations, issuanceId, result));
  }
  try {
    return await revocations.withSessionLock(
      { sessionId: result.sessionId, deadline: Date.now() + GIT_CREDENTIAL_SETTLE_TIMEOUT_MS },
      (tx) => settleIn(tx, revocations, issuanceId, result),
    );
  } catch (error) {
    if (!(error instanceof GitHostError) || error.kind !== 'timeout') throw error;
    await db.transaction().execute(async (tx) => {
      await settleIn(tx, revocations, issuanceId, {
        outcome: 'failed',
        errorCode: 'host_unavailable',
      });
      await revocations.revokeIssuedNow(tx, issuanceId);
    });
    return 'busy';
  }
}

/**
 * Records how a request ended, in the caller's transaction (see
 * {@link settleIssuance}).
 *
 * @param tx - Open transaction.
 * @param revocations - The life of revocable sandbox tokens.
 * @param issuanceId - The request's row.
 * @param result - How it ended.
 * @returns What was decided.
 */
async function settleIn(
  tx: Tx,
  revocations: SandboxTokenRevocations,
  issuanceId: string,
  result: IssuanceResult,
): Promise<IssuanceSettlement> {
  let handed: IssuanceSettlement = 'handed';
  if (result.outcome === 'issued') {
    // The environment's App has no row until it is imported as a stored
    // connection; from then on its row decides, like any other. The marker
    // is read first: read after the row, an import finishing in between
    // would show no row and then the marker, and refuse a good token.
    const live =
      (result.connectionId === ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID &&
        !(await environmentConnectionImported(tx))) ||
      (await tx
        .selectFrom('source_control_connections')
        .select('id')
        .where('id', '=', result.connectionId)
        .where('removed_at', 'is', null)
        .forShare()
        .executeTakeFirst()) !== undefined;
    const grant = result.grant;
    let covered = true;
    if (grant !== undefined) {
      await lockGrantScope(tx, grant.organizationId, result.connectionId, true);
      const record = await grant.registry.connection(result.connectionId, tx);
      if (record === null) covered = false;
      else {
        const connection = grantableConnection(record);
        covered =
          connection.identity === grant.identity &&
          (await repositoryIsGranted(
            tx,
            grant.organizationId,
            connection,
            result.credential.repository,
          ));
      }
    }
    const runner = result.runner;
    const validRunner = runner === undefined || (await lockRunnerSandbox(tx, runner)) === null;
    const session = await tx
      .selectFrom('sessions')
      .select(['status', 'sandbox_id'])
      .select((eb) =>
        projectReferenceMembership(eb.ref('sessions.owner_id'), eb.ref('sessions.project_id')).as(
          'visible',
        ),
      )
      .where('id', '=', result.sessionId)
      .forShare()
      .executeTakeFirst();
    // The row itself, locked: a rotation by a newer request of the session
    // settles it, and then this token no longer works.
    const own = await tx
      .selectFrom('git_credential_issuances')
      .select(['revocation_settled_at', 'revocation_reason'])
      .where('id', '=', issuanceId)
      .forUpdate()
      .executeTakeFirst();
    if (session?.visible === false) handed = 'hidden';
    else if (!live) handed = 'removed';
    else if (session === undefined || isTerminalSessionStatus(session.status)) handed = 'ended';
    else if (!validRunner || (runner !== undefined && session.sandbox_id !== runner.sandboxId))
      handed = 'ended';
    else if (!covered) handed = 'ungranted';
    else if (own?.revocation_settled_at != null) handed = 'superseded';
    else if (own?.revocation_reason != null) handed = 'invalidated';
  }
  await tx
    .updateTable('git_credential_issuances')
    .set({
      outcome: result.outcome,
      error_code: result.outcome === 'failed' ? result.errorCode : null,
      token_expires_at: result.outcome === 'issued' ? result.expiresAt : null,
      completed_at: sql<Date>`now()`,
      ...(result.outcome === 'issued'
        ? {
            connection_id: result.connectionId,
            access: result.access,
            token_sha256: hashToken(result.credential.token),
            canonical_repository: exactGrantPattern(result.credential.repository),
          }
        : {}),
    })
    .where('id', '=', issuanceId)
    .execute();
  if (result.outcome === 'issued') {
    await revocations.recordIssued(tx, {
      issuanceId,
      credential: result.credential,
      connectionId: result.connectionId,
    });
    if (handed !== 'handed') await revocations.revokeIssuedNow(tx, issuanceId);
  }
  return handed;
}

/**
 * Shares the sandbox lock with issuance until its database step commits.
 *
 * @param tx - Open issuance transaction.
 * @param runner - The originally authenticated runner.
 * @returns Why this generation can no longer issue, or null.
 */
async function lockRunnerSandbox(tx: Tx, runner: RunnerGrant) {
  const sandbox = await tx
    .selectFrom('sandboxes')
    .select(['generation', 'status'])
    .where('id', '=', runner.sandboxId)
    .forShare()
    .executeTakeFirst();
  return grantRefusal(sandbox, runner);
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
