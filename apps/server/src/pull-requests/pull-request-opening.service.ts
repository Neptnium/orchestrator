import { randomUUID } from 'node:crypto';
import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  cutToLength,
  isTerminalSessionStatus,
  MAX_PULL_REQUEST_BODY_LENGTH,
  MAX_PULL_REQUEST_ERROR_MESSAGE_LENGTH,
  MAX_PULL_REQUEST_TITLE_LENGTH,
  type PullRequestDetail,
  type PullRequestErrorCode,
  type PullRequestLinkOrigin,
  RunnerCommandSchema,
} from '@app/protocol';
import { sql } from 'kysely';
import type { JobWithMetadata } from 'pg-boss';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { DATABASE, type Db, type Tx } from '../db/database.js';
import type { SessionRow } from '../db/schema.js';
import { EventLogService } from '../events/event-log.service.js';
import {
  GIT_HOST_PROVIDER,
  GitHostError,
  type GitHostProvider,
  type PullRequestDetails,
  type RepositoryRef,
} from '../git-host/git-host-provider.js';
import { type JobPayloads, JobsService } from '../jobs/jobs.service.js';
import { CommandsService, type NewRunnerCommand } from '../sessions/commands.service.js';
import { UnusablePullRequestError } from './pull-request-mapping.js';
import { PullRequestsService } from './pull-requests.service.js';
import { openedPullRequestDetail } from './pull-request-detail.js';

/**
 * How long the server works on opening one pull request before it gives up
 * with `host_unavailable`, in milliseconds. Shorter than the 60 s an
 * agent's request waits for its answer (`PULL_REQUEST_REQUEST_TIMEOUT_MS`).
 */
export const PULL_REQUEST_OPEN_TIMEOUT_MS = 45_000;

/**
 * Most requests of one session's agent the server sends to the git host
 * within {@link PULL_REQUEST_REQUEST_WINDOW_MS}.
 *
 * @remarks
 * A sandbox writes `pull_request.requested` events, and each one makes the
 * server ask the git host. A worker asks once, and again after a refusal it
 * can fix (nothing pushed yet, nothing to merge): ten in ten minutes is far
 * above that, and bounds what a sandbox can make the server ask. A request
 * counts once, from the moment it is let through, whatever the host answers
 * and however often it is retried. The user's route has no such limit.
 */
export const PULL_REQUEST_REQUEST_LIMIT = 10;

/** Sliding window of {@link PULL_REQUEST_REQUEST_LIMIT}, in milliseconds. */
export const PULL_REQUEST_REQUEST_WINDOW_MS = 10 * 60 * 1000;

/** The two commands that answer an agent's request. */
const ANSWER_KINDS = ['session.link_pull_request', 'session.fail_pull_request'] as const;

/** What a pull request is opened with; the head and the base are never the caller's. */
export interface PullRequestInput {
  /** Title. */
  title: string;
  /** Description (Markdown); may be empty. */
  body: string;
  /** Opens it as a draft. */
  draft: boolean;
}

/**
 * A pull request that could not be opened: the code of the protocol and a
 * sentence for whoever asked (the user, or the agent through its tool).
 */
export class PullRequestFailure extends Error {
  /** Error code of the answer. */
  readonly code: PullRequestErrorCode;

  /**
   * Creates the failure.
   *
   * @param code - Error code of the answer.
   * @param message - Reason, cut to the protocol's limit. Never a credential:
   *   what comes from the git host was redacted by its client.
   */
  constructor(code: PullRequestErrorCode, message: string) {
    super(cutToLength(message, MAX_PULL_REQUEST_ERROR_MESSAGE_LENGTH));
    this.name = 'PullRequestFailure';
    this.code = code;
  }
}

/**
 * Maps a failure met while opening a pull request to the protocol's codes.
 *
 * @param error - What was thrown.
 * @param repository - `owner/name` of the repository, for the message.
 * @returns The failure to answer: a git host's `not_found` is a repository
 *   the server cannot see, `forbidden` a permission it lacks, `validation`
 *   a pull request the host refused (its reason is in the message), a rate
 *   limit says when to try again, and the host's other failures are
 *   `host_unavailable`; anything else is `internal`.
 */
export function pullRequestFailureOf(error: unknown, repository: string): PullRequestFailure {
  if (error instanceof PullRequestFailure) return error;
  if (!(error instanceof GitHostError)) {
    return new PullRequestFailure('internal', 'The server could not open the pull request');
  }
  // Without the method, the path and the status: the reason the host gave.
  const reason = error.message.replace(/^.*? answered \d{3}: /, '');
  switch (error.kind) {
    case 'not_configured':
      return new PullRequestFailure(
        'not_configured',
        'This server has no git host configured: it cannot open pull requests',
      );
    case 'not_found':
      return new PullRequestFailure(
        'repository_unavailable',
        `The server's identity on the git host cannot see ${repository}`,
      );
    case 'forbidden':
      return new PullRequestFailure('forbidden', `The git host refused: ${reason}`);
    case 'validation':
      return new PullRequestFailure('rejected', `The git host refused the pull request: ${reason}`);
    case 'rate_limited':
      return new PullRequestFailure(
        'rate_limited',
        error.retryAt === null
          ? "The git host's rate limit is reached; try again later"
          : `The git host's rate limit is reached; try again after ${error.retryAt.toISOString()}`,
      );
    case 'unauthorized':
    case 'server':
    case 'transport':
    case 'timeout':
      return new PullRequestFailure(
        'host_unavailable',
        'The git host failed or did not answer; try again',
      );
  }
}

/** A pull request of a session's branch, opened now or found open. */
interface Opened {
  /** False when the branch already had an open pull request. */
  created: boolean;
  /** Repository of the session, on the git host. */
  repository: RepositoryRef;
  /** The pull request, as the git host answered. */
  details: PullRequestDetails;
}

/**
 * Opens the pull request of a session and links it: for the user
 * (`POST /api/sessions/:id/pull-request`) and for the agent (its
 * `pull_request.requested` event).
 *
 * @remarks
 * - **Never another branch.** The head is the session's branch and the base
 *   its project's default branch, both from the server's rows. A request
 *   only brings a title, a description and the draft flag, so a sandbox
 *   cannot make the server open a pull request for anything else. Only a
 *   worker session has one.
 * - **The git host is the truth.** Whether the branch was pushed and
 *   whether it already has a pull request is asked of the host each time,
 *   never read from `branch.pushed` events, which a sandbox writes.
 * - **Idempotent.** An open pull request of the branch is linked, not
 *   duplicated; a creation the host refuses because another request opened
 *   it meanwhile ends the same way.
 * - **One answer per request.** An agent's request is handled by a job
 *   enqueued with its event. Its answer is a `session.link_pull_request` or
 *   `session.fail_pull_request` command (the runner writes the event: the
 *   server never appends to the log of a session a runner owns), and a
 *   unique index allows one per session and `requestId`.
 * - **Bounded.** A sandbox writes those events. They are handled only for a
 *   live session whose runner announced `pull_requests`, and at most
 *   {@link PULL_REQUEST_REQUEST_LIMIT} per session reach the git host in
 *   {@link PULL_REQUEST_REQUEST_WINDOW_MS}; the next ones are answered
 *   `rate_limited` without a call to it. A request reserves its place
 *   before the host is asked, atomically, and keeps it when it is retried.
 * - **The link only.** `session_pull_request_links` says which pull request
 *   belongs to the session. Its state on the git host (checks, reviews,
 *   mergeability) is the pull request sync's to read and store.
 */
@Injectable()
export class PullRequestOpeningService {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(GIT_HOST_PROVIDER) private readonly gitHost: GitHostProvider,
    @Inject(CommandsService) private readonly commands: CommandsService,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(EventLogService) private readonly eventLog: EventLogService,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(PullRequestsService) private readonly snapshots: PullRequestsService,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('pull-requests');
  }

  /** Registers the handler of the agents' pull request requests. */
  async start(): Promise<void> {
    await this.jobs.work('pull_request.open', (data, job) => this.answerRequest(data, job));
  }

  /**
   * Opens the pull request of one of the user's sessions, or links the one
   * its branch already has. Also works for a session that ended.
   *
   * @param actor - Owner of the session.
   * @param sessionId - Session id.
   * @param input - Title, description and draft flag.
   * @returns The pull request, and whether this call opened it.
   * @throws NotFoundException when the session is absent or owned by someone else.
   * @throws PullRequestFailure with the code to answer.
   */
  async openForUser(
    actor: { id: string },
    sessionId: string,
    input: PullRequestInput,
  ): Promise<{ created: boolean; pullRequest: PullRequestDetail }> {
    const session = await this.db
      .selectFrom('sessions')
      .selectAll()
      .where('id', '=', sessionId)
      .where('owner_id', '=', actor.id)
      .executeTakeFirst();
    if (session === undefined) throw new NotFoundException('Session not found');
    let opened: Opened;
    try {
      opened = await this.open(session, input);
    } catch (error) {
      const failure = this.failureOf(error, session);
      this.logger.warn('pull request not opened', {
        sessionId,
        origin: 'user',
        code: failure.code,
        reason: failure.message,
      });
      throw failure;
    }
    await this.link(session, opened, opened.created ? 'user' : 'detected', null);
    const pullRequest = openedPullRequestDetail({
      host: this.gitHost.name,
      repository: opened.repository,
      details: opened.details,
      readAt: new Date(),
    });
    if (pullRequest === null) {
      throw new PullRequestFailure(
        'host_unavailable',
        `Pull request #${opened.details.number.toString()} is linked, but the git host described it in a way this server cannot show`,
      );
    }
    return { created: opened.created, pullRequest };
  }

  /**
   * Job handler: answers an agent's `pull_request.requested`, once.
   *
   * @remarks
   * The request is read from the stored event (already redacted). A request
   * that has its answer is left alone, so a second run of the job changes
   * nothing. While the git host fails, the job is retried; its last attempt
   * answers the failure.
   *
   * A sandbox writes these events, so two things bound what they cost. A
   * request is handled only for a live session whose runner announced
   * `pull_requests`: any other is dropped before the git host is asked (the
   * user's route still opens the pull request of such a session). And at
   * most {@link PULL_REQUEST_REQUEST_LIMIT} requests of a session are sent
   * to the git host in {@link PULL_REQUEST_REQUEST_WINDOW_MS}: the next
   * ones are answered `rate_limited` without asking it. A request takes its
   * place in that quota before the host is asked and keeps it over the
   * job's retries (`session_pull_request_admissions`).
   *
   * @param data - Session and seq of the event.
   * @param job - Claimed pg-boss attempt.
   * @throws Error to let pg-boss retry, while retries remain.
   */
  async answerRequest(
    data: JobPayloads['pull_request.open'],
    job: JobWithMetadata<unknown>,
  ): Promise<void> {
    const event = await this.eventLog.getEvent(data.sessionId, data.seq);
    if (event?.type !== 'pull_request.requested') return;
    const { requestId, title, body, draft } = event.payload;
    if (await this.answered(data.sessionId, requestId)) return;
    const session = await this.db
      .selectFrom('sessions')
      .selectAll()
      .where('id', '=', data.sessionId)
      .executeTakeFirst();
    if (session === undefined) return;
    const admitted = await this.admit(session.id, requestId, data.seq);
    if (admitted !== true) {
      this.logger.warn('pull request request not handled', {
        sessionId: session.id,
        requestId,
        reason:
          admitted === false ? 'no eligible runner or duplicate request event' : admitted.code,
      });
      if (admitted !== false) await this.fail(session, requestId, admitted);
      return;
    }
    let opened: Opened;
    try {
      opened = await this.open(session, { title, body, draft });
    } catch (error) {
      const failure = this.failureOf(error, session);
      const retried =
        (failure.code === 'host_unavailable' || failure.code === 'internal') &&
        job.retryCount < job.retryLimit;
      this.logger.warn('pull request not opened', {
        sessionId: session.id,
        origin: 'agent',
        requestId,
        code: failure.code,
        reason: failure.message,
        attempt: job.retryCount,
        retried,
      });
      if (retried) throw failure;
      await this.fail(session, requestId, failure);
      return;
    }
    await this.link(session, opened, opened.created ? 'agent' : 'detected', requestId);
  }

  /**
   * Finds the open pull request of the session's branch, or opens one.
   *
   * @param session - The session row.
   * @param input - Title, description and draft flag.
   * @returns The pull request and whether this call opened it.
   * @throws PullRequestFailure or GitHostError; see {@link pullRequestFailureOf}.
   */
  private async open(session: SessionRow, input: PullRequestInput): Promise<Opened> {
    if (!this.gitHost.configured) {
      throw new PullRequestFailure(
        'not_configured',
        'This server has no git host configured: it cannot open pull requests',
      );
    }
    if (session.role !== 'worker') {
      throw new PullRequestFailure('forbidden', 'Only a worker session opens a pull request');
    }
    const project =
      session.project_id === null
        ? undefined
        : await this.db
            .selectFrom('projects')
            .select('default_branch')
            .where('id', '=', session.project_id)
            .executeTakeFirst();
    if (session.branch === null || project === undefined) {
      throw new PullRequestFailure(
        'no_branch',
        'This session has no branch: only a worker of a project has one',
      );
    }
    // Only on the server's own git host, as for credentials.
    const repository =
      session.repo_url === null ? null : this.gitHost.repositoryOf(session.repo_url);
    if (repository === null) {
      throw new PullRequestFailure(
        'not_configured',
        "The server's git host does not serve this session's repository",
      );
    }
    const head = session.branch;
    const base = project.default_branch;
    const signal = AbortSignal.timeout(PULL_REQUEST_OPEN_TIMEOUT_MS);

    const existing = await this.findOpen(repository, head, base, signal);
    if (existing !== null) return { created: false, repository, details: existing };
    if ((await this.gitHost.getBranch(repository, head, { signal })) === null) {
      throw new PullRequestFailure(
        'no_branch',
        `Branch ${head} is not on the git host yet: push it, then ask again`,
      );
    }
    // What leaves for the git host is redacted here, whatever redacted it
    // before: a stored event is, but one stored by an older server, or the
    // user's own text, may still quote a credential.
    const title = cutToLength(secrets.redact(input.title), MAX_PULL_REQUEST_TITLE_LENGTH);
    const body = cutToLength(secrets.redact(input.body), MAX_PULL_REQUEST_BODY_LENGTH);
    try {
      const details = await this.gitHost.createPullRequest(
        repository,
        {
          title,
          head,
          base,
          body: body === '' ? undefined : body,
          draft: input.draft,
        },
        { signal },
      );
      return { created: true, repository, details };
    } catch (error) {
      if (!(error instanceof GitHostError) || error.kind !== 'validation') throw error;
      // Refused: perhaps because another request opened it a moment ago.
      const raced = await this.findOpen(repository, head, base, signal);
      if (raced === null) throw error;
      return { created: false, repository, details: raced };
    }
  }

  /**
   * Reads an open pull request whose head belongs to the session repository.
   *
   * @param repository - The repository.
   * @param head - The session's branch.
   * @param base - The project's default branch.
   * @param signal - Aborts the calls.
   * @returns The one that targets `base`, else the newest; null without any.
   */
  private async findOpen(
    repository: RepositoryRef,
    head: string,
    base: string,
    signal: AbortSignal,
  ): Promise<PullRequestDetails | null> {
    const pulls = await this.gitHost.findPullRequestsByHead(
      repository,
      { branch: head, state: 'open' },
      { signal },
    );
    const owner = repository.owner.toLowerCase();
    const name = repository.name.toLowerCase();
    const sameRepository = pulls.filter((candidate) => {
      const source = candidate.head.repository;
      return (
        source !== null &&
        source.owner.toLowerCase() === owner &&
        source.name.toLowerCase() === name
      );
    });
    const pull =
      sameRepository.find((candidate) => candidate.base.ref === base) ?? sameRepository[0];
    if (pull === undefined) return null;
    return this.gitHost.getPullRequest(repository, pull.number, { signal });
  }

  /**
   * Stores the link between a session and its pull request and, for a live
   * session whose runner takes it, the command that makes the runner write
   * `pull_request.linked`.
   *
   * @param session - The session.
   * @param opened - The pull request.
   * @param origin - How it came to be linked.
   * @param requestId - The agent's request this answers, or null for the user.
   */
  private async link(
    session: SessionRow,
    opened: Opened,
    origin: PullRequestLinkOrigin,
    requestId: string | null,
  ): Promise<void> {
    const { details, repository } = opened;
    const link = {
      git_host: this.gitHost.name,
      repository_owner: repository.owner,
      repository_name: repository.name,
      number: details.number,
      url: details.url,
      head_ref: details.head.ref,
      base_ref: details.base.ref,
      origin,
    };
    const { sandboxId, publishSnapshot } = await this.db.transaction().execute(async (tx) => {
      await this.snapshots.lockChanges(tx);
      // The same pull request linked again keeps its first origin and date.
      const linked = await tx
        .insertInto('session_pull_request_links')
        .values({ session_id: session.id, ...link })
        .onConflict((conflict) =>
          conflict
            .column('session_id')
            .doUpdateSet({ ...link, linked_at: sql<Date>`now()` })
            .where(
              sql<boolean>`(session_pull_request_links.git_host,
                session_pull_request_links.repository_owner,
                session_pull_request_links.repository_name,
                session_pull_request_links.number)
                is distinct from
                (excluded.git_host, excluded.repository_owner, excluded.repository_name, excluded.number)`,
            ),
        )
        .returning('session_id')
        .executeTakeFirst();
      // An agent's request always gets its answer. The user's shows in the
      // timeline when the link is new: asking twice does not write it twice.
      const target =
        requestId === null && linked === undefined ? null : await this.runnerOf(tx, session.id);
      const command = {
        kind: 'session.link_pull_request',
        sessionId: session.id,
        requestId,
        origin,
        number: details.number,
        title: cutToLength(details.title, MAX_PULL_REQUEST_TITLE_LENGTH),
        draft: details.draft,
        headRef: details.head.ref,
        baseRef: details.base.ref,
      } satisfies NewRunnerCommand;
      const stored =
        target === null || !this.deliverable(command)
          ? null
          : requestId === null
            ? await this.commands.enqueue(tx, target, command)
            : await this.commands.enqueueAnswer(tx, target, { ...command, requestId });

      let publishSnapshot: (() => void) | null = null;
      if (linked !== undefined || stored !== null) {
        try {
          publishSnapshot = await this.snapshots.link(tx, {
            sessionId: session.id,
            repository,
            origin,
            pull: details,
            commandId: stored?.commandId ?? null,
          });
        } catch (error) {
          // Keep the creation receipt even when the host's data cannot form a
          // snapshot. The user API reports its existing host_unavailable error.
          if (!(error instanceof UnusablePullRequestError)) throw error;
        }
      }
      return { sandboxId: stored === null ? null : target, publishSnapshot };
    });
    if (sandboxId !== null) this.commands.notify(sandboxId);
    if (publishSnapshot === null) this.bus.publish('session.changed', { sessionId: session.id });
    else publishSnapshot();
    this.logger.info('pull request linked', {
      sessionId: session.id,
      repository: `${repository.owner}/${repository.name}`,
      number: details.number,
      origin,
      requestId,
      opened: opened.created,
      answered: sandboxId !== null,
    });
  }

  /**
   * Answers an agent's request with a failure, when its runner can take it.
   *
   * @param session - The session.
   * @param requestId - The agent's request.
   * @param failure - Code and reason.
   */
  private async fail(
    session: SessionRow,
    requestId: string,
    failure: PullRequestFailure,
  ): Promise<void> {
    const sandboxId = await this.db.transaction().execute(async (tx) => {
      const target = await this.runnerOf(tx, session.id);
      if (target === null) return null;
      const command = {
        kind: 'session.fail_pull_request',
        sessionId: session.id,
        requestId,
        code: failure.code,
        message: failure.message,
      } satisfies NewRunnerCommand;
      if (!this.deliverable(command)) return null;
      const stored = await this.commands.enqueueAnswer(tx, target, command);
      return stored === null ? null : target;
    });
    if (sandboxId !== null) this.commands.notify(sandboxId);
  }

  /**
   * Tells whether an agent's request already has its answer.
   *
   * @param sessionId - Session.
   * @param requestId - The agent's request.
   * @returns True when a link or fail command names it.
   */
  private async answered(sessionId: string, requestId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('runner_commands')
      .select('id')
      .where('session_id', '=', sessionId)
      .where('kind', 'in', ANSWER_KINDS)
      .where(sql<string>`command->>'requestId'`, '=', requestId)
      .limit(1)
      .executeTakeFirst();
    return row !== undefined;
  }

  /**
   * Decides whether an agent's request is sent to the git host, and reserves
   * its place in the session's quota when it is.
   *
   * @remarks
   * The place is taken here, before the git host is asked, in one
   * transaction under a lock of the session: two requests handled at the
   * same moment cannot both take the last one. Only the event that reserved
   * a place can reuse it on a retry. The quota counts only admitted rows
   * on the database's clock, so refusals cannot extend the wait.
   *
   * @param sessionId - Session.
   * @param requestId - The agent's request.
   * @param eventSeq - Sequence of the request event.
   * @returns True to handle it; false to drop it (no eligible runner or
   *   duplicate event); or the `rate_limited` failure to answer.
   */
  private admit(
    sessionId: string,
    requestId: string,
    eventSeq: number,
  ): Promise<boolean | PullRequestFailure> {
    return this.db.transaction().execute(async (tx) => {
      if ((await this.runnerOf(tx, sessionId)) === null) return false;
      await sql`select pg_advisory_xact_lock(hashtextextended(${`orch.pull_request.${sessionId}`}, 0))`.execute(
        tx,
      );
      const held = await tx
        .selectFrom('session_pull_request_admissions')
        .select('event_seq')
        .where('session_id', '=', sessionId)
        .where('request_id', '=', requestId)
        .executeTakeFirst();
      if (held !== undefined) return held.event_seq === eventSeq;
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
        // When the oldest admitted request of the window leaves it.
        const retryAt = new Date(
          new Date(recent.oldest).getTime() + PULL_REQUEST_REQUEST_WINDOW_MS,
        );
        return new PullRequestFailure(
          'rate_limited',
          `Too many pull requests asked for this session; ask again after ${retryAt.toISOString()}`,
        );
      }
      await tx
        .insertInto('session_pull_request_admissions')
        .values({ session_id: sessionId, request_id: requestId, event_seq: eventSeq })
        .execute();
      return true;
    });
  }

  /**
   * Finds the sandbox whose runner can be told about the session's pull
   * request: the session is live and its runner announced `pull_requests`.
   *
   * @remarks
   * The session row is share-locked: a session that ends at the same moment
   * either ended before (no command) or cancels the command this
   * transaction stores, like its other pending commands.
   *
   * @param tx - The transaction that stores the command.
   * @param sessionId - Session.
   * @returns The sandbox id, or null when no command is to be stored.
   */
  private async runnerOf(tx: Tx, sessionId: string): Promise<string | null> {
    const session = await tx
      .selectFrom('sessions')
      .select(['status', 'sandbox_id'])
      .where('id', '=', sessionId)
      .forShare()
      .executeTakeFirst();
    if (session === undefined || session.sandbox_id === null) return null;
    if (isTerminalSessionStatus(session.status)) return null;
    const sandbox = await tx
      .selectFrom('sandboxes')
      .select('runner_capabilities')
      .where('id', '=', session.sandbox_id)
      .executeTakeFirst();
    return sandbox?.runner_capabilities.includes('pull_requests') === true
      ? session.sandbox_id
      : null;
  }

  /**
   * Checks a command against the protocol before it is stored: a runner
   * refuses a frame it cannot parse, and the command would be resent forever.
   *
   * @param command - The command, without its id.
   * @returns False (and a log line) when a runner could not read it.
   */
  private deliverable(command: NewRunnerCommand): boolean {
    const valid = RunnerCommandSchema.safeParse({ ...command, commandId: randomUUID() }).success;
    if (!valid) {
      this.logger.error('pull request command not stored: it does not match the protocol', {
        sessionId: command.sessionId,
        kind: command.kind,
      });
    }
    return valid;
  }

  /**
   * Maps what {@link PullRequestOpeningService.open} threw to the failure to answer.
   *
   * @param error - What was thrown.
   * @param session - The session, for the repository's name in the message.
   * @returns The failure; an unexpected error is logged and becomes `internal`.
   */
  private failureOf(error: unknown, session: SessionRow): PullRequestFailure {
    if (!(error instanceof PullRequestFailure) && !(error instanceof GitHostError)) {
      this.logger.error('opening a pull request failed', {
        sessionId: session.id,
        error: error instanceof Error ? error.message : 'unknown error',
      });
    }
    const repository =
      session.repo_url === null ? null : this.gitHost.repositoryOf(session.repo_url);
    return pullRequestFailureOf(
      error,
      repository === null ? 'the repository' : `${repository.owner}/${repository.name}`,
    );
  }
}
