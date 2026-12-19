import {
  requireSessionWriteAccess,
  sessionMembership,
  sessionVisibility,
} from '../organizations/resource-membership.js';
import { randomUUID } from 'node:crypto';
import { HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  AGENT_DRIVER_LABELS,
  CreateSessionRequestSchema,
  decideReviewRequest,
  FALLBACK_ROLE_AGENT,
  isTerminalReviewRunStatus,
  isTerminalSessionStatus,
  MAX_REVIEW_EXCERPT_LENGTH,
  MAX_SESSION_REVIEW_RUNS,
  REVIEW_ERROR_HTTP_STATUS,
  type RequestReviewRequestSchema,
  type CommandAccepted,
  type ReviewApiError,
  type ReviewErrorCode,
  type ProjectSettings,
  type ReviewerAgent,
  type ReviewRun,
  type RunnerCommand,
  type SessionReviews,
  type UpdateReviewRequest,
} from '@app/protocol';
import { sql } from 'kysely';
import type { z } from 'zod';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { secrets } from '../common/secrets.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import type { SandboxRow, SessionRow } from '../db/schema.js';
import { projectSettingsOf } from '../project-settings/project-settings.service.js';
import { reviewRunChoice } from '../project-settings/session-agent.js';
import {
  checkRunnerGrant,
  type RunnerGrant,
  type RunnerGrantRefusal,
} from '../sandboxes/runner-tokens.js';
import { CommandsService } from '../sessions/commands.service.js';
import {
  type BudgetRefusal,
  budgetRefusalError,
  budgetSubject,
  findBudgetRefusal,
} from '../budgets/budget-accounting.js';
import { type Actor, SessionsService } from '../sessions/sessions.service.js';
import {
  REVIEW_PULL_REQUESTS,
  type BuiltInReview,
  type ReviewPullRequest,
  type ReviewPullRequestChange,
  type ReviewPullRequests,
} from './review-inputs.js';
import { ReviewProjection } from './review-projection.js';
import { reviewCommentsPrompt, reviewRequestText } from './review-prompts.js';
import { ACTIVE_REVIEW_STATUSES, toReviewRun, type ReviewRow } from './review-row.js';

const ERROR_MESSAGES: Record<ReviewErrorCode, string> = {
  no_pull_request: 'The session has no pull request.',
  pull_request_closed: 'The pull request is closed or merged.',
  pull_request_draft: 'Auto review skips draft pull requests.',
  review_in_progress: 'A review is already in progress.',
  already_reviewed: 'This commit already had a review.',
  not_finished: 'A review must finish before it can be archived or restored.',
  already_finished: 'The review already finished.',
  not_completed: 'The review has no result to send.',
  already_delivered: 'The review was already sent.',
  session_closed: 'The worker session or its runner cannot accept review comments.',
};

function refusal(code: ReviewErrorCode): HttpException {
  const body: ReviewApiError = {
    statusCode: REVIEW_ERROR_HTTP_STATUS,
    error: 'Conflict',
    message: ERROR_MESSAGES[code],
    code,
  };
  return new HttpException(body, REVIEW_ERROR_HTTP_STATUS);
}

function defaultReviewer(session: Pick<SessionRow, 'driver'>): ReviewerAgent {
  return { driver: session.driver as ReviewerAgent['driver'], model: null, effort: null };
}

/**
 * Whether a project chose its reviewer role.
 *
 * @remarks
 * Saving any setting stores the whole normalized settings, which fill an
 * unset role with {@link FALLBACK_ROLE_AGENT}; a stored reviewer equal to it
 * is therefore read as unset (also for projects saved before this check).
 * The cost: a project that explicitly picks exactly the fallback agent
 * reviews with the worker's driver instead.
 *
 * @param settings - The project's settings, parsed.
 * @returns True when the reviewer role differs from the fallback.
 */
function choseReviewer(settings: ProjectSettings): boolean {
  const { driver, model, effort, approvalMode } = settings.agents.reviewer;
  return (
    driver !== FALLBACK_ROLE_AGENT.driver ||
    model !== FALLBACK_ROLE_AGENT.model ||
    effort !== FALLBACK_ROLE_AGENT.effort ||
    approvalMode !== FALLBACK_ROLE_AGENT.approvalMode
  );
}

type Creation = Awaited<ReturnType<SessionsService['createIn']>>;
type ReviewDecision =
  { code: ReviewErrorCode } | BudgetRefusal | { run: ReviewRow; created: Creation | null };

/** Locked worker and sandbox used for a comment delivery decision. */
export interface ReviewDeliveryContext {
  worker: SessionRow;
  sandbox: SandboxRow | undefined;
}

/** Committed command to signal, or the protocol reason delivery was refused. */
export type ReviewDeliveryResult =
  { code: ReviewErrorCode } | BudgetRefusal | { commandId: string; sandboxId: string };

/** Review requests, history, pull request signals and delivery of review comments. */
@Injectable()
export class ReviewsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(REVIEW_PULL_REQUESTS) private readonly pullRequests: ReviewPullRequests,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(CommandsService) private readonly commands: CommandsService,
    @Inject(ReviewProjection) private readonly projection: ReviewProjection,
  ) {}

  /**
   * Requests a review of the owner's worker's current pull request head.
   * @param actor - Session owner.
   * @param sessionId - Worker session.
   * @param options - Rerun and per-run reviewer selection.
   * @returns The stored review.
   */
  async request(
    actor: Actor,
    sessionId: string,
    options: z.output<typeof RequestReviewRequestSchema>,
  ): Promise<ReviewRun> {
    const result = await this.db.transaction().execute(async (tx) => {
      await this.sessions.lockCreation(tx);
      const worker = await this.lockSession(tx, sessionId, actor.id);
      if (worker === undefined) throw new NotFoundException('Session not found');
      await requireSessionWriteAccess(tx, sessionId, actor.id);
      return this.requestIn(
        tx,
        worker,
        await this.currentPullRequest(tx, worker),
        'user',
        options,
        actor.id,
      );
    });
    if ('code' in result) {
      throw result.code === 'budget_exhausted' ? budgetRefusalError(result) : refusal(result.code);
    }
    this.notifyRequested(result);
    return toReviewRun(result.run);
  }

  /**
   * Reads the current review snapshot for a session, including archived runs.
   * @param actor - Session owner.
   * @param sessionId - Worker or reviewer session.
   * @returns The snapshot, or null if the session is absent or not owned.
   */
  read(actor: Actor, sessionId: string): Promise<SessionReviews | null> {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (tx) => {
        const session = await tx
          .selectFrom('sessions')
          .selectAll()
          .where('id', '=', sessionId)
          .where(sessionVisibility(actor.id))
          .executeTakeFirst();
        if (session === undefined) return null;
        const runs = await tx
          .selectFrom('review_runs')
          .selectAll()
          .where(session.role === 'reviewer' ? 'reviewer_session_id' : 'session_id', '=', sessionId)
          .orderBy('requested_at', 'desc')
          .orderBy('id', 'desc')
          .limit(MAX_SESSION_REVIEW_RUNS)
          .execute();
        const worker =
          session.role === 'reviewer' && session.parent_session_id !== null
            ? await tx
                .selectFrom('sessions')
                .select('driver')
                .where('id', '=', session.parent_session_id)
                .where(sessionVisibility(actor.id))
                .executeTakeFirst()
            : session;
        const { agent: reviewer } = await this.reviewerAgent(
          tx,
          session.project_id,
          worker ?? session,
        );
        return { reviewer, runs: runs.map(toReviewRun) };
      });
  }

  /**
   * Cancels an owned active run and schedules a stop of its reviewer.
   * @param actor - Worker owner.
   * @param id - Review run id.
   * @returns The cancelled run.
   */
  async cancel(actor: Actor, id: string): Promise<ReviewRun> {
    const cancelled = await this.db.transaction().execute(async (tx) => {
      const row = await this.lockOwnedRun(tx, actor, id);
      const updated = await this.cancelIn(tx, row, 'The review was cancelled on request.');
      if (updated === null) throw refusal('already_finished');
      return updated;
    });
    this.notifyChanged(cancelled);
    return toReviewRun(cancelled);
  }

  /**
   * Archives or restores an owned, final run.
   * @param actor - Worker owner.
   * @param id - Review run id.
   * @param request - Desired archive state.
   * @returns The updated run.
   */
  async update(actor: Actor, id: string, request: UpdateReviewRequest): Promise<ReviewRun> {
    const updated = await this.db.transaction().execute(async (tx) => {
      const row = await this.lockOwnedRun(tx, actor, id);
      if (!isTerminalReviewRunStatus(row.status)) throw refusal('not_finished');
      if (request.archived === (row.archived_at !== null)) return row;
      return tx
        .updateTable('review_runs')
        .set({ archived_at: request.archived ? sql<Date>`clock_timestamp()` : null })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
    });
    this.notifyChanged(updated);
    return toReviewRun(updated);
  }

  /**
   * Queues an owned run's comments exactly once and persists the receipt.
   * @param actor - Worker owner.
   * @param id - Review run id.
   * @returns The command id of the worker prompt.
   */
  async deliver(actor: Actor, id: string): Promise<CommandAccepted> {
    const result = await this.db.transaction().execute(async (tx) => {
      const workerId = await tx
        .selectFrom('review_runs')
        .select('session_id')
        .where('id', '=', id)
        .executeTakeFirst();
      const context =
        workerId === undefined
          ? null
          : await this.lockDeliveryContext(tx, workerId.session_id, actor.id);
      if (context === null) throw new NotFoundException('Review not found');
      const run = await this.lockOwnedRun(tx, actor, id);
      const delivery = await this.deliverIn(tx, run, context);
      if ('code' in delivery) {
        throw delivery.code === 'budget_exhausted'
          ? budgetRefusalError(delivery)
          : refusal(delivery.code);
      }
      return { run, ...delivery };
    });
    this.commands.notify(result.sandboxId);
    this.notifyChanged(result.run);
    return { commandId: result.commandId, mayBeCancelledOnStop: true };
  }

  /**
   * Applies pull request sync and auto-review decisions inside the sync transaction.
   *
   * @remarks
   * Call after storing the new pull request snapshot and before locking its session.
   * Repeated or delayed signals are safe because the decision uses the stored snapshot.
   *
   * @param tx - Pull request sync transaction.
   * @param sessionId - Worker whose pull request changed.
   * @param change - Kind of change emitted by pull request sync.
   * @returns A callback to publish signals after the sync transaction commits.
   */
  async applyPullRequestChange(
    tx: Tx,
    sessionId: string,
    change: ReviewPullRequestChange,
  ): Promise<(() => void) | undefined> {
    await this.sessions.lockCreation(tx);
    const worker = await this.lockSession(tx, sessionId);
    if (worker === undefined) return undefined;
    const pr = await this.currentPullRequest(tx, worker);
    if (pr === null) return undefined;
    const active = await tx
      .selectFrom('review_runs')
      .selectAll()
      .where('session_id', '=', worker.id)
      .where('status', 'in', ACTIVE_REVIEW_STATUSES)
      .forUpdate()
      .executeTakeFirst();
    const reason =
      pr.state === 'closed'
        ? 'The pull request was closed.'
        : pr.state === 'merged'
          ? 'The pull request was merged.'
          : 'The pull request head changed.';
    const expired =
      active !== undefined &&
      (pr.state === 'closed' ||
        pr.state === 'merged' ||
        pr.headCommit !== active.head_commit ||
        pr.number !== active.pull_request_number);
    const cancelled = expired ? await this.cancelIn(tx, active, reason) : null;
    const requested =
      worker.automation.autoReview && change !== 'closed' && change !== 'merged'
        ? await this.requestIn(tx, worker, pr, 'auto', { rerun: false, agent: null })
        : null;
    return () => {
      if (cancelled !== null) this.notifyChanged(cancelled);
      if (requested !== null && 'run' in requested) this.notifyRequested(requested);
    };
  }

  /**
   * Returns completed built-in reviews for the pull request projection.
   * @param db - Connection or snapshot used for the projection.
   * @param sessionId - Worker session.
   * @param number - Linked pull request number.
   * @returns Entries in protocol order for combination with host reviews.
   */
  async builtInReviews(db: DbOrTx, sessionId: string, number: number): Promise<BuiltInReview[]> {
    const rows = await db
      .selectFrom('review_runs')
      .selectAll()
      .where('session_id', '=', sessionId)
      .where('pull_request_number', '=', number)
      .where('status', '=', 'completed')
      .orderBy('ended_at')
      .orderBy('id')
      .execute();
    const catalogs = await db
      .selectFrom('driver_model_catalogs')
      .select(['driver', 'models'])
      .where(
        'user_id',
        '=',
        db.selectFrom('sessions').select('owner_id').where('id', '=', sessionId),
      )
      .execute();
    const models = new Map(catalogs.map(({ driver, models }) => [driver, models]));
    return rows.flatMap((row): BuiltInReview[] => {
      if (row.verdict === null) return [];
      const model = models
        .get(row.agent.driver)
        ?.find(({ id, isDefault }) =>
          row.agent.model === null ? isDefault : id === row.agent.model,
        );
      return [
        {
          id: row.id,
          source: 'built_in',
          author: (model?.label ?? row.agent.model ?? AGENT_DRIVER_LABELS[row.agent.driver]).slice(
            0,
            200,
          ),
          state: row.verdict,
          summary: (row.summary ?? '').slice(0, MAX_REVIEW_EXCERPT_LENGTH),
          commitSha: row.head_commit,
          submittedAt: row.ended_at?.toISOString() ?? null,
          url: null,
        },
      ];
    });
  }

  /**
   * Wakes the review streams after a committed update.
   * @param row - Run that changed.
   */
  notifyChanged(row: ReviewRow): void {
    this.bus.publish('session.reviews', { sessionId: row.session_id });
    if (row.status === 'completed') {
      this.bus.publish('session.changed', { sessionId: row.session_id });
      this.bus.publish('session.review_completed', { sessionId: row.session_id });
    }
    if (row.reviewer_session_id !== null) {
      this.bus.publish('session.reviews', { sessionId: row.reviewer_session_id });
    }
  }

  /**
   * Locks the worker and captures capability for a delivery decision.
   * @param tx - Delivery transaction.
   * @param sessionId - Worker session.
   * @param ownerId - Optional owner filter for HTTP requests.
   * @returns Locked worker and its sandbox, or null when absent.
   */
  async lockDeliveryContext(
    tx: Tx,
    sessionId: string,
    ownerId?: string,
  ): Promise<ReviewDeliveryContext | null> {
    let lookup = tx.selectFrom('sessions').select('sandbox_id').where('id', '=', sessionId);
    if (ownerId !== undefined) lookup = lookup.where(sessionMembership(ownerId));
    const target = await lookup.executeTakeFirst();
    if (target === undefined) return null;
    // The sandbox monitor takes the sandbox lock before the session lock.
    const sandbox =
      target.sandbox_id === null
        ? undefined
        : await tx
            .selectFrom('sandboxes')
            .selectAll()
            .where('id', '=', target.sandbox_id)
            .forShare()
            .executeTakeFirst();
    const worker = await this.lockSession(tx, sessionId, ownerId);
    if (worker === undefined) return null;
    return { worker, sandbox: sandbox?.id === worker.sandbox_id ? sandbox : undefined };
  }

  /**
   * Persists the prompt and receipt in the same transaction.
   * @param tx - Delivery transaction.
   * @param run - Locked review row.
   * @param context - Locked delivery target.
   * @returns A command to signal after commit or the refusal code.
   */
  async deliverIn(
    tx: Tx,
    run: ReviewRow,
    { worker, sandbox }: ReviewDeliveryContext,
  ): Promise<ReviewDeliveryResult> {
    if (run.status !== 'completed' || (run.verdict === 'approved' && run.comments.length === 0)) {
      return { code: 'not_completed' };
    }
    if (run.delivery_command_id !== null) return { code: 'already_delivered' };
    const acceptsDelivery =
      sandbox !== undefined &&
      (sandbox.status === 'running' ||
        sandbox.status === 'idle_stopping' ||
        sandbox.status === 'sleeping' ||
        sandbox.status === 'waking' ||
        sandbox.status === 'wake_failed' ||
        (sandbox.status === 'starting' && sandbox.wake_attempt_id !== null));
    if (
      worker.archived_at !== null ||
      worker.status === 'stopping' ||
      isTerminalSessionStatus(worker.status) ||
      !acceptsDelivery ||
      (await this.commands.findDetach(tx, worker.id)) !== undefined ||
      (await this.commands.isContinuing(tx, worker.id)) ||
      !(
        sandbox.runner_capabilities.includes('prompt.source') ||
        sandbox.runner_capabilities.includes('reviews')
      )
    ) {
      return { code: 'session_closed' };
    }
    const { text, commentCount } = reviewCommentsPrompt(toReviewRun(run));
    const delivery = await this.commands.tryEnqueuePrompt(tx, sandbox.id, {
      kind: 'session.prompt',
      sessionId: worker.id,
      text,
      source: {
        kind: 'review_comments',
        origin: 'built_in',
        reviewId: run.id,
        pullRequestNumber: run.pull_request_number,
        commentCount,
      },
    });
    if (!('commandId' in delivery)) return delivery;
    const { commandId } = delivery;
    await tx
      .updateTable('review_runs')
      .set({ delivery_command_id: commandId, delivered_at: sql<Date>`clock_timestamp()` })
      .where('id', '=', run.id)
      .execute();
    return { commandId, sandboxId: sandbox.id };
  }

  /**
   * Fails active reviews assigned to a runner that lacks the reviews capability.
   * @param sandboxId - Sandbox of the runner that sent hello.
   * @param isCurrent - Connection fence, checked while holding the run locks.
   */
  async runnerLacksReviews(sandboxId: string, isCurrent: () => boolean): Promise<void> {
    const failed = await this.db
      .transaction()
      .execute(async (tx) => {
        const runs = await tx
          .selectFrom('review_runs')
          .innerJoin('sessions', 'sessions.id', 'review_runs.reviewer_session_id')
          .selectAll('review_runs')
          .where('sessions.sandbox_id', '=', sandboxId)
          .where('review_runs.status', 'in', ACTIVE_REVIEW_STATUSES)
          .forUpdate('review_runs')
          .execute();
        if (!isCurrent()) return [];
        const updated = [];
        for (const run of runs) {
          const row = await this.projection.fail(tx, run, 'The runner does not support reviews.');
          if (row !== null) updated.push(row);
        }
        if (!isCurrent()) throw new ReviewRunnerSuperseded();
        return updated;
      })
      .catch((error: unknown) => {
        if (error instanceof ReviewRunnerSuperseded) return [];
        throw error;
      });
    for (const run of failed) this.notifyChanged(run);
  }

  /**
   * Checks that an outbox review prompt is still eligible at dispatch time.
   * @param command - Stored review prompt.
   * @param grant - The grant of the connected runner's token: its tokens stay
   *   locked through the send (`checkRunnerGrant`), so the end of the sandbox
   *   commits after it or refuses it.
   * @param send - Synchronously sends to the still-current connection.
   * @returns Whether the command was eligible for dispatch, and the refusal
   *   when the grant no longer holds (nothing was sent).
   */
  dispatchPrompt(
    command: Extract<RunnerCommand, { kind: 'session.prompt' }>,
    grant: Pick<RunnerGrant, 'sandboxId' | 'generation' | 'connectionId'>,
    send: () => void,
  ): Promise<{ dispatched: boolean; refused: RunnerGrantRefusal | null; deferred?: true }> {
    const source = command.source;
    const { sandboxId } = grant;
    return this.db.transaction().execute(async (tx) => {
      const refused = await checkRunnerGrant(tx, grant, true);
      if (refused !== null) return { dispatched: false, refused };
      const sandbox = await tx
        .selectFrom('sandboxes')
        .select(['status', 'wake_attempt_id'])
        .where('id', '=', sandboxId)
        .executeTakeFirstOrThrow();
      if (sandbox.status === 'idle_stopping' || sandbox.wake_attempt_id !== null)
        return { dispatched: false, refused: null, deferred: true };
      let target = tx
        .selectFrom('sessions')
        .select('id')
        .where('id', '=', command.sessionId)
        .where('sandbox_id', '=', sandboxId)
        .where('status', 'in', ['provisioning', 'ready', 'running', 'waiting_permission']);
      if (source?.kind !== 'review_request') target = target.where('archived_at', 'is', null);
      const session = await target.forShare().executeTakeFirst();
      if (session === undefined) return { dispatched: false, refused: null };
      if (source?.kind === 'review_request') {
        const run = await tx
          .selectFrom('review_runs')
          .select('id')
          .where('id', '=', source.reviewId)
          .where('reviewer_session_id', '=', command.sessionId)
          .where('prompt_command_id', '=', command.commandId)
          .where('status', 'in', ACTIVE_REVIEW_STATUSES)
          .forShare()
          .executeTakeFirst();
        if (run === undefined) return { dispatched: false, refused: null };
      }
      send();
      return { dispatched: true, refused: null };
    });
  }

  private async requestIn(
    tx: Tx,
    worker: SessionRow,
    pr: ReviewPullRequest | null,
    requestedBy: 'user' | 'auto',
    options: z.output<typeof RequestReviewRequestSchema>,
    reviewerCreator = worker.owner_id,
  ): Promise<ReviewDecision> {
    const runs =
      pr === null
        ? []
        : await tx
            .selectFrom('review_runs')
            .select(['status', 'head_commit'])
            .where('session_id', '=', worker.id)
            .where((eb) =>
              eb.or([
                eb('status', 'in', ACTIVE_REVIEW_STATUSES),
                eb('head_commit', '=', pr.headCommit),
              ]),
            )
            .execute();
    const decision = decideReviewRequest({
      pullRequest: pr,
      runs: runs.map(({ status, head_commit }) => ({ status, headCommit: head_commit })),
      requestedBy,
      rerun: options.rerun,
    });
    if (!decision.allowed) return { code: decision.code };
    if (pr === null) throw new Error('Review request allowed without a pull request');
    const own = await this.reviewerAgent(tx, worker.project_id, worker, true);
    const agent = options.agent ?? own.agent;
    if (requestedBy === 'auto') {
      // A sync records host changes even if automatic review cannot start.
      // Keep the budget lock through creation and the enqueue below.
      const subject = await budgetSubject(tx, worker.id);
      if (subject !== undefined) {
        const exhausted = await findBudgetRefusal(tx, subject);
        if (exhausted !== null) return exhausted;
      }
    }
    const run = await tx
      .insertInto('review_runs')
      .values({
        id: randomUUID(),
        session_id: worker.id,
        pull_request_number: pr.number,
        pull_request_title: secrets.redact(pr.title),
        head_commit: pr.headCommit,
        agent: JSON.stringify(agent),
        trigger: decision.trigger,
        status: 'requested',
        delivered_at: null,
        started_at: null,
        ended_at: null,
        archived_at: null,
        effects_at: null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    let created: Creation;
    try {
      created = await this.sessions.createIn(
        tx,
        { id: reviewerCreator },
        CreateSessionRequestSchema.parse({
          name: `Review PR #${String(pr.number)}`,
          role: 'reviewer',
          projectId: worker.project_id,
          parentSessionId: worker.id,
          repoUrl: worker.project_id === null ? worker.repo_url : null,
        }),
        {
          // A project's chosen reviewer role resolves in createIn (with its approval
          // mode); an inherited one (no project, or none chosen) is passed as is.
          ...reviewRunChoice(options.agent ?? (own.chosen ? null : agent)),
          ...(options.accountId === undefined ? {} : { accountId: options.accountId }),
        },
      );
    } catch (error) {
      // Expected provisioning refusals happen before createIn writes any rows.
      if (!(error instanceof HttpException) || ![403, 404, 409, 429].includes(error.getStatus()))
        throw error;
      const failed = await this.projection.fail(tx, run, error.message);
      return { run: failed ?? run, created: null };
    }
    const prompt = await this.commands.enqueue(tx, created.sandboxId, {
      kind: 'session.prompt',
      sessionId: created.sessionId,
      text: reviewRequestText(toReviewRun(run)),
      source: {
        kind: 'review_request',
        reviewId: run.id,
        pullRequestNumber: pr.number,
        headCommit: pr.headCommit,
      },
    });
    const updated = await tx
      .updateTable('review_runs')
      .set({ reviewer_session_id: created.sessionId, prompt_command_id: prompt.commandId })
      .where('id', '=', run.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    return { run: updated, created };
  }

  private notifyRequested({ run, created }: { run: ReviewRow; created: Creation | null }): void {
    if (created !== null) this.sessions.notifyCreated(created);
    this.notifyChanged(run);
  }

  /**
   * The reviewer of a worker's runs: the project's reviewer role when the
   * project chose one, else the worker's own driver.
   *
   * @param tx - Transaction.
   * @param projectId - The worker's project, or null.
   * @param fallback - The worker, whose driver is inherited.
   * @param lock - Lock the project row (share) until the transaction ends.
   * @returns The agent, and whether it is the project's chosen role.
   */
  private async reviewerAgent(
    tx: Tx,
    projectId: string | null,
    fallback: Pick<SessionRow, 'driver'>,
    lock = false,
  ): Promise<{ agent: ReviewerAgent; chosen: boolean }> {
    if (projectId === null) return { agent: defaultReviewer(fallback), chosen: false };
    const query = tx.selectFrom('projects').select('settings').where('id', '=', projectId);
    const project = await (lock ? query.forShare() : query).executeTakeFirstOrThrow();
    const settings = projectSettingsOf(project);
    // A project that never chose a reviewer reviews with the session's own driver.
    if (!choseReviewer(settings)) return { agent: defaultReviewer(fallback), chosen: false };
    const { driver, model, effort } = settings.agents.reviewer;
    return { agent: { driver, model, effort }, chosen: true };
  }

  private cancelIn(tx: Tx, run: ReviewRow, reason: string): Promise<ReviewRow | null> {
    return this.projection.transition(tx, run, 'cancelled', { reason });
  }

  private async currentPullRequest(tx: Tx, session: SessionRow): Promise<ReviewPullRequest | null> {
    if (session.role !== 'worker') return null;
    const pr = await this.pullRequests.find(tx, session.id);
    return pr === null
      ? null
      : { ...pr, state: pr.state === 'open' && pr.draft ? 'draft' : pr.state };
  }

  private lockSession(tx: Tx, id: string, userId?: string): Promise<SessionRow | undefined> {
    let query = tx.selectFrom('sessions').selectAll().where('id', '=', id);
    if (userId !== undefined) query = query.where(sessionMembership(userId));
    return query.forNoKeyUpdate().executeTakeFirst();
  }

  private async lockOwnedRun(tx: Tx, actor: Actor, id: string): Promise<ReviewRow> {
    const row = await tx
      .selectFrom('review_runs')
      .innerJoin('sessions', 'sessions.id', 'review_runs.session_id')
      .selectAll('review_runs')
      .where('review_runs.id', '=', id)
      .where(sessionMembership(actor.id))
      .forUpdate('review_runs')
      .executeTakeFirst();
    if (row === undefined) throw new NotFoundException('Review not found');
    await requireSessionWriteAccess(tx, row.session_id, actor.id);
    return row;
  }
}

class ReviewRunnerSuperseded extends Error {}
