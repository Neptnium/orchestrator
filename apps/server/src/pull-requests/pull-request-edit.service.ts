import { HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  cutToLength,
  isTerminalSessionStatus,
  MAX_PULL_REQUEST_BODY_LENGTH,
  MAX_PULL_REQUEST_TITLE_LENGTH,
  RUNNER_AUTH_HTTP_STATUS,
  type PullRequestEditErrorCode,
  type RunnerPullRequestEdit,
  type RunnerPullRequestEditOutcome,
} from '@app/protocol';
import { AuditService } from '../audit/audit.service.js';
import { type AuditActorInput, type AuditOrigin } from '../audit/audit-record.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { DATABASE, type Db } from '../db/database.js';
import { GitHostError } from '../git-host/git-host-provider.js';
import { OrganizationPoliciesService } from '../organizations/organization-policies.service.js';
import { workerReviewRefusal } from '../organizations/review-policy.js';
import { checkRunnerGrant, type RunnerGrant } from '../sandboxes/runner-tokens.js';
import { SourceControlRegistry } from '../source-control/source-control-registry.js';
import { pullRequestFailureOf, PullRequestsService } from './pull-requests.service.js';

/** Bound of one edit on the git host. */
const EDIT_TIMEOUT_MS = 30_000;

/** A refusal of the edit, with the code the agent's command prints. */
class EditRefusal extends Error {
  constructor(
    readonly code: PullRequestEditErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'EditRefusal';
  }
}

/**
 * The agent's edit of its own pull request (`gh pr edit`, `gh pr ready`,
 * `glab mr update` in the sandbox, sent by the runner).
 *
 * @remarks
 * Same rules as opening one: only a worker session of a project, only
 * through a connection on the repository's host with its write access, and
 * not when the policy refuses the session's pull requests. Only the
 * session's own pull request changes, and only its title, description and
 * draft state. Every attempt is audited (`pull_request.edit`); the stored
 * copy is refreshed from the host afterwards.
 */
@Injectable()
export class PullRequestEditService {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(SourceControlRegistry) private readonly registry: SourceControlRegistry,
    @Inject(OrganizationPoliciesService) private readonly policies: OrganizationPoliciesService,
    @Inject(PullRequestsService) private readonly pullRequests: PullRequestsService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('pull-requests');
  }

  /**
   * Changes the session's own pull request for its agent.
   *
   * @param grant - The runner's credential.
   * @param sessionId - The agent's session, attached to that runner's sandbox.
   * @param edit - What to change.
   * @param origin - Request origin, for the audit.
   * @returns The pull request as it is now, or why nothing changed.
   * @throws HttpException for a runner credential no longer valid;
   *   NotFoundException for a session that is not the runner's or has ended.
   */
  async runnerEdit(
    grant: RunnerGrant,
    sessionId: string,
    edit: RunnerPullRequestEdit,
    origin: AuditOrigin,
  ): Promise<RunnerPullRequestEditOutcome> {
    const invalid = await checkRunnerGrant(this.db, grant, true);
    if (invalid !== null) {
      throw new HttpException(
        'Runner credential is no longer valid.',
        invalid === 'replaced' ? 401 : RUNNER_AUTH_HTTP_STATUS[invalid],
      );
    }
    const session = await this.db
      .selectFrom('sessions')
      .leftJoin('projects', 'projects.id', 'sessions.project_id')
      .leftJoin('pull_requests', 'pull_requests.session_id', 'sessions.id')
      .select([
        'sessions.id',
        'sessions.status',
        'sessions.role',
        'sessions.repo_url',
        'projects.organization_id',
        'pull_requests.number',
        'pull_requests.host_state',
        'pull_requests.repo_owner',
        'pull_requests.repo_name',
        'pull_requests.base_ref',
      ])
      .where('sessions.id', '=', sessionId)
      .where('sessions.sandbox_id', '=', grant.sandboxId)
      .executeTakeFirst();
    if (session === undefined || isTerminalSessionStatus(session.status)) {
      throw new NotFoundException();
    }
    const actor: AuditActorInput = { kind: 'runner', sandboxId: grant.sandboxId, sessionId };
    const fields = (['title', 'body', 'draft'] as const).filter((key) => edit[key] !== undefined);
    const record = (
      outcome: 'success' | 'denied' | 'failure',
      detail: { code?: PullRequestEditErrorCode; message?: string },
    ) =>
      this.audit.record({
        action: 'pull_request.edit',
        actor,
        origin,
        outcome,
        organizationId: session.organization_id,
        target: { kind: 'session', id: sessionId },
        metadata: {
          pullRequestNumber: session.number,
          requestedNumber: edit.number,
          fields,
          draft: edit.draft,
          code: detail.code,
          message: detail.message,
        },
      });
    try {
      const edited = await this.apply(session, edit);
      await record('success', {});
      await this.pullRequests.requestSync(this.db, [sessionId]);
      return { outcome: 'edited', ...edited };
    } catch (error) {
      const refusal =
        error instanceof EditRefusal
          ? error
          : error instanceof GitHostError
            ? new EditRefusal(
                'host_error',
                pullRequestFailureOf(
                  error,
                  `${session.repo_owner ?? ''}/${session.repo_name ?? ''}`,
                ).message,
              )
            : null;
      if (refusal === null) throw error;
      await record(refusal.code === 'host_error' ? 'failure' : 'denied', {
        code: refusal.code,
        message: refusal.message,
      });
      this.logger.info('pull request edit refused', { sessionId, code: refusal.code });
      return { outcome: 'refused', code: refusal.code, message: refusal.message };
    }
  }

  private async apply(
    session: {
      role: string;
      repo_url: string | null;
      organization_id: string | null;
      number: number | null;
      host_state: 'open' | 'closed' | 'merged' | null;
      repo_owner: string | null;
      repo_name: string | null;
      base_ref: string | null;
    },
    edit: RunnerPullRequestEdit,
  ): Promise<{ number: number; url: string; title: string; draft: boolean }> {
    if (session.role !== 'worker' || session.organization_id === null) {
      throw new EditRefusal(
        'forbidden',
        'Only a worker session of a project opens or changes a pull request.',
      );
    }
    const own = session.number;
    if (own === null || session.repo_url === null) {
      throw new EditRefusal(
        'no_pull_request',
        'This session has no pull request: open it first (gh pr create, glab mr create or orch-pr).',
      );
    }
    if (edit.number !== undefined && edit.number !== own) {
      throw new EditRefusal(
        'not_own',
        `#${String(edit.number)} is not this session's pull request (#${String(own)}): only the session's own can change.`,
      );
    }
    if (session.host_state === 'closed' || session.host_state === 'merged') {
      throw new EditRefusal('closed', `Pull request #${String(own)} is ${session.host_state}.`);
    }
    const organizationId = session.organization_id;
    const signal = AbortSignal.timeout(EDIT_TIMEOUT_MS);
    return this.registry.useRepository(
      session.repo_url,
      organizationId,
      async (serving) => {
        const update = serving.provider.changeRequests?.updatePullRequest;
        if (update === undefined) {
          throw new EditRefusal(
            'unsupported',
            'The source control connection of this repository cannot change pull requests.',
          );
        }
        const repository = {
          owner: serving.canonical.owner,
          name: serving.canonical.name,
          id: serving.canonical.id,
        };
        if (
          session.repo_owner !== null &&
          session.repo_name !== null &&
          (session.repo_owner.toLowerCase() !== repository.owner.toLowerCase() ||
            session.repo_name.toLowerCase() !== repository.name.toLowerCase())
        ) {
          throw new EditRefusal('not_own', "The session's pull request is in another repository.");
        }
        // What may open a pull request may change it: the same policy check.
        const layers = await this.policies.layers(this.db, organizationId);
        const refusal = await workerReviewRefusal(
          layers,
          serving.provider,
          repository,
          session.base_ref ?? '',
          signal,
        );
        if (refusal !== null) throw new EditRefusal('forbidden', refusal);
        // What leaves for the git host is redacted, as when opening one.
        const details = await update(
          repository,
          own,
          {
            ...(edit.title === undefined
              ? {}
              : {
                  title: cutToLength(secrets.redact(edit.title), MAX_PULL_REQUEST_TITLE_LENGTH),
                }),
            ...(edit.body === undefined
              ? {}
              : { body: cutToLength(secrets.redact(edit.body), MAX_PULL_REQUEST_BODY_LENGTH) }),
            ...(edit.draft === undefined ? {} : { draft: edit.draft }),
          },
          { signal },
        );
        return {
          number: details.number,
          url: details.url,
          title: details.title,
          draft: details.draft,
        };
      },
      signal,
    );
  }
}
