import { randomUUID } from 'node:crypto';
import { HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { sql } from 'kysely';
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
import { GitHostError, GitHostPartialUpdate } from '../git-host/git-host-provider.js';
import { OrganizationPoliciesService } from '../organizations/organization-policies.service.js';
import { workerReviewRefusal } from '../organizations/review-policy.js';
import { checkRunnerGrant, type RunnerGrant } from '../sandboxes/runner-tokens.js';
import { SourceControlRegistry } from '../source-control/source-control-registry.js';
import {
  PULL_REQUEST_REQUEST_LIMIT,
  PULL_REQUEST_REQUEST_WINDOW_MS,
  pullRequestFailureOf,
  PullRequestsService,
} from './pull-requests.service.js';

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
        'pull_requests.url',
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
      detail: { code?: PullRequestEditErrorCode; message?: string; partial?: true },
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
          partial: detail.partial,
        },
      });
    try {
      const edited = await this.apply(sessionId, session, edit);
      await record('success', {});
      await this.pullRequests.requestSync(this.db, [sessionId]);
      return { outcome: 'edited', ...edited };
    } catch (error) {
      const partial = error instanceof GitHostPartialUpdate;
      const refusal =
        error instanceof EditRefusal
          ? error
          : partial
            ? new EditRefusal('partial', error.message)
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
      await record(refusal.code === 'host_error' || partial ? 'failure' : 'denied', {
        code: refusal.code,
        message: refusal.message,
        ...(partial ? { partial: true } : {}),
      });
      // Part of it changed: the stored copy follows the host.
      if (partial) await this.pullRequests.requestSync(this.db, [sessionId]);
      this.logger.info('pull request edit refused', { sessionId, code: refusal.code });
      return { outcome: 'refused', code: refusal.code, message: refusal.message };
    }
  }

  private async apply(
    sessionId: string,
    session: {
      role: string;
      repo_url: string | null;
      organization_id: string | null;
      number: number | null;
      host_state: 'open' | 'closed' | 'merged' | null;
      repo_owner: string | null;
      repo_name: string | null;
      base_ref: string | null;
      url: string | null;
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
    if (edit.url !== undefined && !samePage(edit.url, session.url)) {
      throw new EditRefusal(
        'not_own',
        `${edit.url} is not this session's pull request (${session.url ?? `#${String(own)}`}): only the session's own can change.`,
      );
    }
    if (edit.repository !== undefined && !sameRepository(edit.repository, session.repo_url)) {
      throw new EditRefusal(
        'not_own',
        `${edit.repository} is not this session's repository (${repositoryName(session.repo_url)}): only the session's own pull request #${String(own)} can change.`,
      );
    }
    if (session.host_state === 'closed' || session.host_state === 'merged') {
      throw new EditRefusal('closed', `Pull request #${String(own)} is ${session.host_state}.`);
    }
    await this.admit(sessionId);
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

  /**
   * Counts the edit against the session's budget of git host calls, the one
   * opening a pull request uses (`session_pull_request_admissions`, at most
   * {@link PULL_REQUEST_REQUEST_LIMIT} in {@link PULL_REQUEST_REQUEST_WINDOW_MS}),
   * under the same session lock.
   *
   * @param sessionId - The session.
   * @throws EditRefusal `rate_limited` with the time to try again.
   */
  private async admit(sessionId: string): Promise<void> {
    const retryAt = await this.db.transaction().execute(async (tx) => {
      await sql`select pg_advisory_xact_lock(hashtextextended(${`orch.pull_request.${sessionId}`}, 0))`.execute(
        tx,
      );
      const recent = await tx
        .selectFrom('session_pull_request_admissions')
        .select((eb) => [
          eb.fn.countAll<string>().as('count'),
          eb.fn.min('admitted_at').as('oldest'),
        ])
        .where('session_id', '=', sessionId)
        .where(
          'admitted_at',
          '>',
          sql<Date>`now() - make_interval(secs => ${PULL_REQUEST_REQUEST_WINDOW_MS / 1000})`,
        )
        .executeTakeFirstOrThrow();
      if (Number(recent.count) >= PULL_REQUEST_REQUEST_LIMIT) {
        return new Date(new Date(recent.oldest).getTime() + PULL_REQUEST_REQUEST_WINDOW_MS);
      }
      // An edit has no event: its own request id, never reused.
      await tx
        .insertInto('session_pull_request_admissions')
        .values({ session_id: sessionId, request_id: `edit:${randomUUID()}`, event_seq: 1 })
        .execute();
      return null;
    });
    if (retryAt !== null) {
      throw new EditRefusal(
        'rate_limited',
        `This session asked the git host too often; try again after ${retryAt.toISOString()}.`,
      );
    }
  }
}

/**
 * Whether two pull request pages are the same: scheme and host, path
 * without a trailing slash, case-insensitively; query and fragment ignored.
 * @param named - The URL the command named.
 * @param own - The session's pull request URL, or null.
 * @returns True for the same page.
 */
function samePage(named: string, own: string | null): boolean {
  const a = URL.parse(named);
  const b = own === null ? null : URL.parse(own);
  if (a === null || b === null) return false;
  const path = (url: URL) => url.pathname.replace(/\/+$/, '').toLowerCase();
  return a.origin.toLowerCase() === b.origin.toLowerCase() && path(a) === path(b);
}

/**
 * The host and path of a repository URL, without `.git`, lowercased.
 * @param repoUrl - The session's repository URL.
 * @returns `host/owner/name`, or null.
 */
function repositoryName(repoUrl: string | null): string | null {
  const url = repoUrl === null ? null : URL.parse(repoUrl);
  if (url === null) return null;
  const path = url.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  return `${url.host}/${path}`.toLowerCase();
}

/**
 * Whether a `--repo` value names the session's repository: `owner/name`,
 * `host/owner/name` or a URL, with or without `.git`.
 * @param named - What the command named.
 * @param repoUrl - The session's repository URL.
 * @returns True for the same repository.
 */
function sameRepository(named: string, repoUrl: string | null): boolean {
  const own = repositoryName(repoUrl);
  if (own === null) return false;
  const text = named
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .toLowerCase();
  return text === own || text === own.slice(own.indexOf('/') + 1);
}
