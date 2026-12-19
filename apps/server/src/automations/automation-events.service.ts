import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  AUTOMATION_FAILURE_REASONS,
  type AutomationEvent,
  type AutomationEventKind,
  AutomationEventSchema,
  type AutomationFailureReason,
  cutToLength,
  isKnownSourceControlProvider,
  type PullRequestReview,
  MAX_AUTOMATION_EVENT_CHECKS,
  MAX_AUTOMATION_EVENT_ID_LENGTH,
  MAX_GIT_REF_LENGTH,
  MAX_PULL_REQUEST_REVIEWS,
  MAX_PULL_REQUEST_TITLE_LENGTH,
  type SessionStatus,
  type SourceControlProviderKind,
} from '@app/protocol';
import { sql } from 'kysely';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { DATABASE, type Db, type Tx } from '../db/database.js';
import type { ReviewTrackState, SessionRow } from '../db/schema.js';
import { JobsService } from '../jobs/jobs.service.js';
import {
  type PullRequestEventSpec,
  type PullRequestEventsAfter,
  type PullRequestEventsBefore,
  pullRequestEvents,
  reviewStatesChanged,
} from '../pull-requests/pull-request-events.js';
import { AUTOMATION_CLOCK, type AutomationClock } from './automation-schedules.service.js';

/**
 * Days an observed event and its delivery receipts are kept. The sources
 * show an event once (on a change of the stored state); the receipts only
 * turn away a second delivery of the same event, which comes within
 * minutes (a retried job) or not at all.
 */
export const AUTOMATION_EVENT_RETENTION_DAYS = 30;

/**
 * Days a review's state is kept once it stopped changing. Long enough for
 * any pull request still open to keep its requests for changes numbered.
 */
export const AUTOMATION_REVIEW_STATE_RETENTION_DAYS = 180;

/** Most events, and most receipts, one `automations.retain` run deletes. */
export const AUTOMATION_EVENT_PRUNE_LIMIT = 10_000;

/** Rows deleted per statement, so no statement holds many row locks for long. */
const PRUNE_BATCH = 1_000;

/** Longest check name an event carries, in characters. */
const MAX_CHECK_NAME_LENGTH = 255;

/** Longest pull request URL an event carries, in characters. */
const MAX_URL_LENGTH = 500;

/** A pull request reading, as {@link AutomationEventsService.recordPullRequest} needs it. */
export interface PullRequestEventsInput {
  /** The session whose pull request was read. */
  sessionId: string;
  /** The provider that served it (`github`, `gitlab`). */
  provider: string;
  /** Its repository on the provider. */
  repository: { owner: string; name: string };
  /** The stored row before the reading. */
  before: PullRequestEventsBefore;
  /** The reading. */
  after: PullRequestEventsAfter;
  /** Page, title and branches of the pull request read. */
  pull: {
    url: string | null;
    title: string | null;
    headRef: string | null;
    baseRef: string | null;
  };
  /** Names of its failing checks. */
  failingChecks: readonly string[];
}

/**
 * Names an event: its kind, its scope and its key. A scope too long for
 * the protocol's limit is replaced by its digest.
 *
 * @param kind - The event's kind.
 * @param scope - What it is about (a pull request, a session, a run).
 * @param key - What names it within the scope, or empty.
 * @returns The event id.
 */
export function automationEventId(kind: AutomationEventKind, scope: string, key = ''): string {
  const id = (part: string) => [kind, part, ...(key === '' ? [] : [key])].join(':');
  const readable = id(scope);
  if (readable.length <= MAX_AUTOMATION_EVENT_ID_LENGTH) return readable;
  return id(createHash('sha256').update(scope).digest('hex'));
}

/** An issue event as Task Sync observed it, see {@link AutomationEventsService.recordIssue}. */
export interface IssueEventInput {
  kind: 'issue.opened' | 'issue.labeled';
  tracker: 'github' | 'jira' | 'linear';
  /** The project's tracker row, so the id is stable per tracker link. */
  trackerId: string;
  /** The issue as the tracker returned it (untrusted text). */
  issue: { id: string; key: string; title: string; url: string };
  /** The label of `issue.labeled`; null for `issue.opened`. */
  label: string | null;
}

/**
 * Joins an upstream chain and an automation, without repeating one.
 *
 * @param chain - Automations upstream.
 * @param automationId - The automation to add, last.
 * @returns The new chain.
 */
export function extendChain(chain: readonly string[], automationId: string): string[] {
  return [...chain.filter((id) => id !== automationId), automationId];
}

/** What an event needs to know about a session. */
type EventSession = Pick<SessionRow, 'id' | 'project_id' | 'title' | 'branch' | 'role'>;

/**
 * Records the events event automations listen to (docs/protocol.md,
 * "Automations", "Event triggers").
 *
 * @remarks
 * Each `record*` method runs in the transaction that changed the state the
 * event is about (the pull request copy, the session status, the run), so
 * an event is recorded exactly when its change commits. An event is kept
 * only when an enabled automation of its project, not archived, listens to
 * its kind; its row is unique by project and id, so the same event recorded
 * again does nothing (two projects on one repository each keep theirs), and
 * a new row queues one `automation.event` job that offers it to the
 * automations that listened when it was recorded (`AutomationRunsService`):
 * one created while the delivery was queued does not get it. Recording never fails the caller:
 * an event the protocol cannot carry is logged and dropped.
 */
@Injectable()
export class AutomationEventsService {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(AUTOMATION_CLOCK) private readonly now: AutomationClock,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('automation-events');
  }

  /**
   * Records the events a reading of a session's pull request shows: CI
   * failed or passed, opened, ready for review, changes requested, merged.
   *
   * @param tx - The transaction that stores the reading.
   * @param input - The reading, the stored row before it, and the pull request's details.
   */
  async recordPullRequest(tx: Tx, input: PullRequestEventsInput): Promise<void> {
    const specs = pullRequestEvents(input.before, input.after);
    const reviewsMoved = reviewStatesChanged(input.before, input.after);
    if (specs.length === 0 && !reviewsMoved) return;
    const session = await this.sessionOf(tx, input.sessionId);
    if (session?.project_id == null) return;
    const scope = `${input.provider}:${input.repository.owner}/${input.repository.name}#${String(input.after.number)}`;
    const episodes = reviewsMoved
      ? await this.trackReviews(tx, session.project_id, scope, input.after.reviews, specs)
      : new Map<string, number>();
    const chain = await this.sessionChain(tx, session.id);
    const pullRequest: AutomationEvent['pullRequest'] = {
      number: input.after.number,
      url: urlOrNull(input.pull.url),
      title:
        input.pull.title === null
          ? null
          : cutToLength(input.pull.title, MAX_PULL_REQUEST_TITLE_LENGTH),
      headSha: input.after.head_sha,
      baseBranch: branchOrNull(input.pull.baseRef),
    };
    for (const spec of specs) {
      let key = spec.key;
      if (spec.kind === 'pull_request.changes_requested') {
        // Named at the project's level: the same request read by another
        // session of the project (one that replaced a deleted one) is the same.
        const episode = spec.review === null ? undefined : episodes.get(spec.review.id);
        if (episode === undefined) continue;
        key = `${spec.review?.id ?? ''}#${String(episode)}`;
      }
      await this.record(tx, session.project_id, chain, {
        id: automationEventId(spec.kind, scope, key),
        kind: spec.kind,
        occurredAt: this.now().toISOString(),
        provider: providerOrNull(input.provider),
        branch: branchOrNull(input.pull.headRef ?? session.branch),
        session: { id: session.id, title: session.title },
        pullRequest,
        failingChecks:
          spec.kind === 'ci.failed'
            ? input.failingChecks
                .slice(0, MAX_AUTOMATION_EVENT_CHECKS)
                .map((name) => cutToLength(name, MAX_CHECK_NAME_LENGTH))
            : [],
        review: spec.review,
        failedRun: null,
      });
    }
  }

  /**
   * Keeps the state of each review of a pull request at the project's level,
   * and numbers the requests for changes of each review (its episodes).
   *
   * @remarks
   * Kept whatever the automations listening (one paused while a reviewer
   * approves must not leave a stale request behind). A candidate (a request
   * the session's own readings show as new) is a new episode unless the
   * project already saw this review request changes and not change since: a
   * session replacing a deleted one, or a second session on the pull
   * request, reads the same request with no submission time of its own on
   * GitLab. A review first seen requesting changes outside a candidate
   * (tracking just started) is recorded without an event. A review a
   * complete reading no longer lists (a GitLab reviewer removed) becomes
   * `absent`, its episodes kept, so asking it again is a new request.
   *
   * @param tx - The reading's transaction.
   * @param projectId - The session's project.
   * @param scope - The pull request, as event ids name it.
   * @param reviews - Its reviews in this reading.
   * @param specs - The events the reading shows.
   * @returns The episode of each candidate that is a new request for changes.
   */
  private async trackReviews(
    tx: Tx,
    projectId: string,
    scope: string,
    reviews: readonly PullRequestReview[],
    specs: readonly PullRequestEventSpec[],
  ): Promise<Map<string, number>> {
    const episodes = new Map<string, number>();
    const candidates = new Set(
      specs.flatMap((spec) =>
        spec.kind === 'pull_request.changes_requested' && spec.review !== null
          ? [spec.review.id]
          : [],
      ),
    );
    const stored = new Map(
      (
        await tx
          .selectFrom('automation_review_states')
          .select(['review_id', 'state', 'episode'])
          .where('project_id', '=', projectId)
          .where('scope', '=', scope)
          .execute()
      ).map((row) => [row.review_id, row]),
    );
    const write = async (reviewId: string, state: ReviewTrackState, episode: number) => {
      await tx
        .insertInto('automation_review_states')
        .values({ project_id: projectId, scope, review_id: reviewId, state, episode })
        .onConflict((conflict) =>
          conflict
            .columns(['project_id', 'scope', 'review_id'])
            .doUpdateSet({ state, episode, updated_at: sql<Date>`now()` }),
        )
        .execute();
    };
    for (const review of reviews) {
      const before = stored.get(review.id);
      const newRequest = review.state === 'changes_requested' && before?.state !== review.state;
      const episode = (before?.episode ?? 0) + (newRequest ? 1 : 0);
      if (newRequest && candidates.has(review.id)) episodes.set(review.id, episode);
      if (before?.state !== review.state) await write(review.id, review.state, episode);
    }
    // A list cut at its limit may leave out reviews that are still there.
    if (reviews.length < MAX_PULL_REQUEST_REVIEWS) {
      const listed = new Set(reviews.map((review) => review.id));
      for (const [reviewId, row] of stored) {
        if (!listed.has(reviewId) && row.state !== 'absent') {
          await write(reviewId, 'absent', row.episode);
        }
      }
    }
    return episodes;
  }

  /**
   * Records the end of a worker session of a project: `session.finished`
   * when it stopped, `session.failed` when it failed or crashed.
   *
   * @param tx - The transaction that writes the terminal status.
   * @param session - The session row before the status changed.
   * @param status - Its new, terminal status.
   */
  async recordSessionEnd(tx: Tx, session: SessionRow, status: SessionStatus): Promise<void> {
    if (session.role !== 'worker' || session.project_id === null) return;
    const kind = status === 'stopped' ? 'session.finished' : 'session.failed';
    const pull = await this.pullRequestOf(tx, session.id);
    await this.record(tx, session.project_id, await this.sessionChain(tx, session.id), {
      id: automationEventId(kind, session.id),
      kind,
      occurredAt: this.now().toISOString(),
      provider: pull.provider,
      branch: branchOrNull(session.branch),
      session: { id: session.id, title: session.title },
      pullRequest: pull.pullRequest,
      failingChecks: [],
      review: null,
      failedRun: null,
    });
  }

  /**
   * Records `issue.opened` or `issue.labeled` for the project's tracker.
   *
   * @remarks
   * The id is the kind, the tracker link, the issue and the label: the
   * GitHub webhook and a Task Sync poll that see the same label record one
   * event.
   *
   * @param tx - The transaction that took the issue in.
   * @param projectId - The project.
   * @param input - The issue and the label.
   */
  async recordIssue(tx: Tx, projectId: string, input: IssueEventInput): Promise<void> {
    const label = input.label?.slice(0, 100) ?? null;
    await this.record(tx, projectId, [], {
      id: automationEventId(
        input.kind,
        `${input.trackerId}:${input.issue.id}`,
        label?.toLowerCase() ?? '',
      ),
      kind: input.kind,
      occurredAt: this.now().toISOString(),
      provider: input.tracker === 'github' ? 'github' : null,
      branch: null,
      session: null,
      pullRequest: null,
      failingChecks: [],
      review: null,
      failedRun: null,
      issue: {
        tracker: input.tracker,
        id: input.issue.id.slice(0, 200),
        key: input.issue.key.slice(0, 200),
        title: input.issue.title.slice(0, 300),
        url: input.issue.url.slice(0, 500),
        label,
      },
    });
  }

  /**
   * Records `automation.run_failed` for a run that just failed.
   *
   * @param tx - The transaction that marked the run failed.
   * @param runId - The run.
   */
  async recordRunFailed(tx: Tx, runId: string): Promise<void> {
    const run = await tx
      .selectFrom('automation_runs')
      .innerJoin('automations', 'automations.id', 'automation_runs.automation_id')
      .select([
        'automation_runs.id',
        'automation_runs.automation_id',
        'automation_runs.session_id',
        'automation_runs.reason',
        'automation_runs.message',
        'automation_runs.chain',
        'automations.name',
        'automations.project_id',
      ])
      .where('automation_runs.id', '=', runId)
      .where('automation_runs.status', '=', 'failed')
      .executeTakeFirst();
    if (run === undefined || !isFailureReason(run.reason)) return;
    const session = run.session_id === null ? undefined : await this.sessionOf(tx, run.session_id);
    const pull =
      session === undefined
        ? { provider: null, pullRequest: null }
        : await this.pullRequestOf(tx, session.id);
    await this.record(tx, run.project_id, extendChain(run.chain, run.automation_id), {
      id: automationEventId('automation.run_failed', run.id),
      kind: 'automation.run_failed',
      occurredAt: this.now().toISOString(),
      provider: pull.provider,
      branch: branchOrNull(session?.branch ?? null),
      session: session === undefined ? null : { id: session.id, title: session.title },
      pullRequest: pull.pullRequest,
      failingChecks: [],
      review: null,
      failedRun: {
        automationId: run.automation_id,
        runId: run.id,
        name: run.name,
        reason: run.reason,
        message: run.message,
      },
    });
  }

  /**
   * Deletes the events and delivery receipts older than
   * {@link AUTOMATION_EVENT_RETENTION_DAYS}, at most
   * {@link AUTOMATION_EVENT_PRUNE_LIMIT} of each per call.
   *
   * @remarks
   * Runs in the hourly `automations.retain` job and is idempotent; rows a
   * concurrent transaction holds are left for a later run.
   *
   * @returns The number of rows deleted.
   */
  async prune(): Promise<number> {
    let deleted = 0;
    for (const [table, columns, time, days] of [
      ['automation_events', 'project_id, id', 'created_at', AUTOMATION_EVENT_RETENTION_DAYS],
      [
        'automation_event_deliveries',
        'automation_id, event_id',
        'created_at',
        AUTOMATION_EVENT_RETENTION_DAYS,
      ],
      [
        'automation_review_states',
        'project_id, scope, review_id',
        'updated_at',
        AUTOMATION_REVIEW_STATE_RETENTION_DAYS,
      ],
    ] as const) {
      let count = 0;
      while (count < AUTOMATION_EVENT_PRUNE_LIMIT) {
        const batch = Math.min(PRUNE_BATCH, AUTOMATION_EVENT_PRUNE_LIMIT - count);
        const { rows } = await sql<{ one: number }>`
          delete from ${sql.table(table)} where (${sql.raw(columns)}) in (
            select ${sql.raw(columns)} from ${sql.table(table)}
            where ${sql.ref(time)} < now() - make_interval(days => ${days})
            limit ${batch}
            for update skip locked
          )
          returning 1 as one
        `.execute(this.db);
        count += rows.length;
        if (rows.length < batch) break;
      }
      deleted += count;
    }
    if (deleted > 0) this.logger.info('deleted automation events and receipts', { count: deleted });
    return deleted;
  }

  /**
   * Keeps an event when an automation listens to it, once per id, and queues
   * its delivery.
   * @param tx - The caller's transaction.
   * @param projectId - The event's project.
   * @param chain - Automations whose runs led to the event.
   * @param event - The event.
   */
  private async record(
    tx: Tx,
    projectId: string,
    chain: readonly string[],
    event: AutomationEvent,
  ): Promise<void> {
    const parsed = AutomationEventSchema.safeParse(event);
    if (!parsed.success) {
      this.logger.warn('automation event dropped', {
        kind: event.kind,
        issues: parsed.error.issues.map((issue) => issue.path.join('.')),
      });
      return;
    }
    const listeners = await this.listenersOf(tx, projectId, event.kind);
    if (listeners.length === 0) return;
    const inserted = await tx
      .insertInto('automation_events')
      .values({
        id: event.id,
        project_id: projectId,
        kind: event.kind,
        chain: JSON.stringify(chain),
        listeners: JSON.stringify(listeners),
        detail: JSON.stringify(parsed.data),
      })
      .onConflict((conflict) => conflict.columns(['project_id', 'id']).doNothing())
      .returning('id')
      .executeTakeFirst();
    if (inserted === undefined) return;
    await this.jobs.send(
      'automation.event',
      { projectId, eventId: event.id },
      { db: tx, singletonKey: `${projectId}:${event.id}` },
    );
  }

  /**
   * The enabled automations of a project, not archived, that listen to an event kind.
   * @param tx - The caller's transaction.
   * @param projectId - The project.
   * @param kind - The event kind.
   * @returns Their ids, in order.
   */
  private async listenersOf(
    tx: Tx,
    projectId: string,
    kind: AutomationEventKind,
  ): Promise<string[]> {
    // An archived project's automations rest, as its schedules do.
    const rows = await tx
      .selectFrom('automations')
      .innerJoin('projects', 'projects.id', 'automations.project_id')
      .select('automations.id')
      .where('automations.project_id', '=', projectId)
      .where('projects.archived_at', 'is', null)
      .where('automations.enabled', '=', true)
      .where('automations.event_trigger', 'is not', null)
      .where(sql<boolean>`automations.event_trigger -> 'events' ? ${kind}`)
      .orderBy('automations.id')
      .execute();
    return rows.map(({ id }) => id);
  }

  private sessionOf(tx: Tx, sessionId: string): Promise<EventSession | undefined> {
    return tx
      .selectFrom('sessions')
      .select(['id', 'project_id', 'title', 'branch', 'role'])
      .where('id', '=', sessionId)
      .executeTakeFirst();
  }

  /**
   * The automations whose runs led to a session: its creator's chain and the creator.
   * @param tx - The caller's transaction.
   * @param sessionId - The session.
   * @returns The chain; empty for a session no automation created.
   */
  private async sessionChain(tx: Tx, sessionId: string): Promise<string[]> {
    const origin = await tx
      .selectFrom('automation_sessions')
      .select('chain')
      .where('session_id', '=', sessionId)
      .executeTakeFirst();
    return origin?.chain ?? [];
  }

  /**
   * The provider and pull request linked to a session, when there is one.
   * @param tx - The caller's transaction.
   * @param sessionId - The session.
   * @returns Both, null when the session has none.
   */
  private async pullRequestOf(
    tx: Tx,
    sessionId: string,
  ): Promise<Pick<AutomationEvent, 'provider' | 'pullRequest'>> {
    const row = await tx
      .selectFrom('pull_requests')
      .select(['host', 'number', 'url', 'title', 'head_sha', 'base_ref'])
      .where('session_id', '=', sessionId)
      .executeTakeFirst();
    if (row === undefined) return { provider: null, pullRequest: null };
    return {
      provider: providerOrNull(row.host),
      pullRequest:
        row.number === null
          ? null
          : {
              number: row.number,
              url: urlOrNull(row.url),
              title:
                row.title === null ? null : cutToLength(row.title, MAX_PULL_REQUEST_TITLE_LENGTH),
              headSha: row.head_sha,
              baseBranch: branchOrNull(row.base_ref),
            },
    };
  }
}

function providerOrNull(provider: string): SourceControlProviderKind | null {
  return isKnownSourceControlProvider(provider) ? provider : null;
}

function branchOrNull(branch: string | null): string | null {
  return branch === null || branch === '' ? null : cutToLength(branch, MAX_GIT_REF_LENGTH);
}

function urlOrNull(url: string | null): string | null {
  return url === null || url.length > MAX_URL_LENGTH ? null : url;
}

function isFailureReason(reason: string | null): reason is AutomationFailureReason {
  return (AUTOMATION_FAILURE_REASONS as readonly (string | null)[]).includes(reason);
}
