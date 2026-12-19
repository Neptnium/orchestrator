import {
  ConflictException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  APP_DISPLAY_NAME,
  CreateSessionRequestSchema,
  isAllowed,
  MAX_SESSION_TITLE_LENGTH,
  MAX_TASK_SYNC_ERROR_LENGTH,
  MAX_TASK_SYNC_ITEMS_LISTED,
  MAX_TASK_SYNC_RULES_PER_PROJECT,
  sessionSlug,
  type CreateTaskSyncRuleSchema,
  type Me,
  type TaskSyncErrorCode,
  type TaskSyncItem,
  type TaskSyncOverview,
  type TaskSyncRule,
  type UpdateTaskSyncRuleSchema,
} from '@app/protocol';
import { sql, type Expression, type ExpressionBuilder, type SqlBool } from 'kysely';
import { z } from 'zod';
import { AutomationEventsService } from '../automations/automation-events.service.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { GitHostError } from '../git-host/git-host-provider.js';
import { JobsService } from '../jobs/jobs.service.js';
import { secrets } from '../common/secrets.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db } from '../db/database.js';
import type { Database } from '../db/schema.js';
import {
  TrackerRequestError,
  type IssueTrackerProvider,
  type LabeledTrackerIssue,
  type TrackerIssue,
  type TrackerIssueDetail,
} from '../issue-trackers/issue-tracker-provider.js';
import type { ProjectIssueTrackerRow } from '../issue-trackers/issue-tracker-tables.js';
import { IssueTrackersService } from '../issue-trackers/issue-trackers.service.js';
import { projectActor } from '../organizations/organization-access.js';
import { CommandsService } from '../sessions/commands.service.js';
import { SessionsService } from '../sessions/sessions.service.js';
import type { TaskSyncItemRow, TaskSyncRuleRow } from './task-sync-tables.js';
import { taskSyncPrompt } from './task-sync-prompt.js';

/** How often the poller looks for due rules and synced issues. */
const TICK_MS = 30_000;

/** Longest a poll or a write-back may take before it is abandoned. */
const TRACKER_TIMEOUT_MS = 20_000;

/** Lease on a synced issue being launched or followed: another server skips it meanwhile. */
const LEASE_MS = 2 * 60_000;

/** How often a started issue is followed (pull request, merge, comments). */
const FOLLOW_INTERVAL_MS = 60_000;

/** Longest wait between two failed write-backs. */
const MAX_BACKOFF_MS = 60 * 60_000;

/** Rules and issues handled per pass. */
const BATCH = 10;

/** Issues one poll of a rule takes in, the tracker's most recent first. */
const MAX_ISSUES_PER_POLL = 50;

/** The session no longer exists (it was deleted with its sandbox or project). */
const SESSION_GONE = 'The session was deleted';

/** The tracker refused a write: what the page says. */
const READ_ONLY_MESSAGE =
  'The tracker refused to write (comment or status change). Grant write access to the token or the GitHub App; until then the issue is followed read-only.';

/** Thrown in a session's creation transaction when another server already launched the issue. */
class AlreadyLaunched extends Error {}

/** Thrown in a session's creation transaction when the rule changed or paused meanwhile. */
class RuleChanged extends Error {}

/** Thrown before a write when the issue is no longer in the linked tracker scope. */
class OutOfScope extends Error {}

/** The issue left the tracker scope: what the page says. */
const OUT_OF_SCOPE_MESSAGE =
  'The issue is no longer in the project’s tracker scope (the repository or the tracker project changed, or the issue moved): nothing more is written to it.';

/** Payload fields of a GitHub `issues` delivery the hint reads; nothing else is used. */
const GitHubIssueHintSchema = z.looseObject({
  action: z.string(),
  repository: z.looseObject({
    name: z.string().max(200),
    owner: z.looseObject({ login: z.string().max(200) }),
  }),
  issue: z.looseObject({ number: z.int().positive(), id: z.int().positive() }).optional(),
  label: z.looseObject({ name: z.string().max(100) }).optional(),
});

/** A tracker failure, classified for the page. */
interface Problem {
  code: TaskSyncErrorCode;
  message: string;
}

/**
 * Classifies a tracker failure without keeping provider text.
 *
 * @param error - The failure.
 * @param denied - Code for a refusal (401 or 403).
 * @returns Code and message for the page.
 */
function trackerProblem(error: unknown, denied: TaskSyncErrorCode = 'permission_denied'): Problem {
  const refused =
    (error instanceof TrackerRequestError && (error.status === 401 || error.status === 403)) ||
    (error instanceof GitHostError &&
      (error.kind === 'unauthorized' ||
        error.kind === 'forbidden' ||
        (error.kind === 'not_found' && error.notInstalled)));
  if (refused) {
    return {
      code: denied,
      message:
        denied === 'write_back_denied'
          ? READ_ONLY_MESSAGE
          : 'The tracker refused access: check the credentials linked in the project settings.',
    };
  }
  if (error instanceof GitHostError) {
    return {
      code: denied === 'write_back_denied' ? 'write_back_failed' : 'tracker_unreachable',
      message:
        error.kind === 'timeout'
          ? 'GitHub did not answer in time.'
          : error.kind === 'rate_limited'
            ? 'GitHub rate-limited the request; it is retried later.'
            : 'GitHub could not be reached.',
    };
  }
  if (error instanceof TrackerRequestError) {
    if (error.status === 401 || error.status === 403) {
      return {
        code: denied,
        message:
          denied === 'write_back_denied'
            ? READ_ONLY_MESSAGE
            : 'The tracker refused access: check the credentials linked in the project settings.',
      };
    }
    return {
      code: denied === 'write_back_denied' ? 'write_back_failed' : 'tracker_unreachable',
      message:
        error.status === undefined
          ? 'The tracker did not answer.'
          : `The tracker answered HTTP ${String(error.status)}.`,
    };
  }
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return { code: 'tracker_unreachable', message: 'The tracker did not answer in time.' };
  }
  const message =
    error instanceof HttpException ? error.message : 'The tracker could not be reached.';
  return {
    code: denied === 'write_back_denied' ? 'write_back_failed' : 'tracker_unreachable',
    message: secrets.redact(message).slice(0, MAX_TASK_SYNC_ERROR_LENGTH),
  };
}

/**
 * Tells whether an issue passes a rule's label and assignee filters.
 *
 * @param rule - The rule.
 * @param issue - The issue, with its labels and assignees.
 * @returns True when the rule takes the issue.
 */
export function taskSyncMatches(
  rule: Pick<TaskSyncRuleRow, 'label' | 'assignee'>,
  issue: Pick<LabeledTrackerIssue, 'labels' | 'assignees'>,
): boolean {
  const label = rule.label.toLowerCase();
  if (!issue.labels.some((name) => name.toLowerCase() === label)) return false;
  if (rule.assignee === null) return true;
  const assignee = rule.assignee.toLowerCase();
  return issue.assignees.some((name) => name.toLowerCase() === assignee);
}

function toRule(row: TaskSyncRuleRow): TaskSyncRule {
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    enabled: row.enabled,
    label: row.label,
    assignee: row.assignee,
    agent: row.agent,
    instructions: row.instructions,
    writeBack: {
      commentOnStart: row.comment_on_start,
      commentOnPullRequest: row.comment_on_pull_request,
      closeOnMerge: row.close_on_merge,
      doneStatus: row.done_status,
    },
    pollMinutes: row.poll_minutes,
    createdBy: row.created_by,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    lastPolledAt: row.last_polled_at?.toISOString() ?? null,
    lastError:
      row.last_error_code === null || row.last_error_at === null
        ? null
        : {
            code: row.last_error_code,
            message: row.last_error_message ?? '',
            at: row.last_error_at.toISOString(),
          },
  };
}

function toItem(row: TaskSyncItemRow): TaskSyncItem {
  return {
    id: row.id,
    ruleId: row.rule_id,
    issue: { id: row.issue_id, key: row.issue_key, title: row.issue_title, url: row.issue_url },
    status: row.status,
    sessionId: row.session_id,
    pullRequestUrl: row.pull_request_url,
    readOnly: row.read_only,
    error:
      row.error_code === null || row.error_at === null
        ? null
        : {
            code: row.error_code,
            message: row.error_message ?? '',
            at: row.error_at.toISOString(),
          },
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

/**
 * Delay before the next try of a failed write-back: doubling minutes, capped at an hour.
 * @param attempts - Failed tries so far.
 * @returns The delay in milliseconds.
 */
function backoff(attempts: number): number {
  return Math.min(MAX_BACKOFF_MS, 60_000 * 2 ** Math.min(attempts, 10));
}

/**
 * Task Sync: rules that turn labelled issues of a project's tracker into
 * worker sessions, and the follow-up on each issue.
 *
 * @remarks
 * Postgres holds every state. A rule is polled every `poll_minutes` (a
 * GitHub `issues` webhook only makes it due now); each matched issue gets
 * one `task_sync_items` row, unique on (rule, issue), so a webhook and a
 * poll racing take it in once. The row is launched by
 * {@link SessionsService.create}: the session's own transaction moves it
 * from `queued` to `started`, so two servers launching it at once create
 * one session (the second transaction rolls back). Rows are leased with
 * `next_attempt_at` while tracker calls run: no row lock is held across a
 * network call.
 */
@Injectable()
export class TaskSyncService {
  private readonly logger: JsonLogger;
  private timer: NodeJS.Timeout | null = null;
  private running: { abort: AbortController; done: Promise<void> } | null = null;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(IssueTrackersService) private readonly trackers: IssueTrackersService,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(CommandsService) private readonly commands: CommandsService,
    @Inject(AutomationEventsService) private readonly events: AutomationEventsService,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('task-sync');
  }

  /**
   * Starts polling after server startup, and the worker of the GitHub issue
   * events the webhook queued.
   * @returns When the worker is registered.
   */
  async start(): Promise<void> {
    await this.jobs.work('task_sync.issue_event', async (data) => {
      // Throws while GitHub does not answer: pg-boss tries the job again.
      await this.recordGitHubIssue(data.projectId, data.reference, data.action, data.label);
    });
    this.timer ??= setInterval(() => {
      void this.tick().catch((error: unknown) => {
        this.logger.warn('task sync pass failed', { error: String(error) });
      });
    }, TICK_MS).unref();
  }

  /** Stops polling and waits for the pass in flight. */
  async stop(): Promise<void> {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.running?.abort.abort();
    await this.running?.done.catch(() => undefined);
  }

  /**
   * Makes one pass: polls the due rules, launches the queued issues and
   * follows the started ones. Concurrent calls in this process share it.
   *
   * @returns When the pass ends.
   */
  tick(): Promise<void> {
    if (this.running !== null) return this.running.done;
    const abort = new AbortController();
    const done = (async () => {
      await this.pollDueRules(abort.signal);
      await this.launchQueued();
      await this.followStarted(abort.signal);
    })().finally(() => {
      this.running = null;
    });
    this.running = { abort, done };
    return done;
  }

  /**
   * Reads a project's rules and latest synced issues.
   *
   * @param user - Caller (route access checked `project.read`).
   * @param projectId - Project id.
   * @returns The page's data.
   */
  async overview(user: Me, projectId: string): Promise<TaskSyncOverview> {
    const [tracker, rules, items, actor] = await Promise.all([
      this.db
        .selectFrom('project_issue_trackers')
        .select('provider')
        .where('project_id', '=', projectId)
        .executeTakeFirst(),
      this.db
        .selectFrom('task_sync_rules')
        .selectAll()
        .where('project_id', '=', projectId)
        .orderBy('created_at')
        .orderBy('id')
        .execute(),
      this.db
        .selectFrom('task_sync_items')
        .selectAll()
        .where('project_id', '=', projectId)
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(MAX_TASK_SYNC_ITEMS_LISTED)
        .execute(),
      projectActor(this.db, projectId, user),
    ]);
    return {
      tracker: tracker?.provider ?? null,
      canManage: isAllowed(actor, 'project.task_sync.manage'),
      rules: rules.map(toRule),
      items: items.map(toItem),
    };
  }

  /**
   * Creates a rule; its sessions run as the creator.
   *
   * @param user - Project admin.
   * @param projectId - Project id.
   * @param input - The rule.
   * @returns The rule.
   * @throws ConflictException when the project has no tracker or too many rules.
   */
  async createRule(
    user: Me,
    projectId: string,
    input: z.output<typeof CreateTaskSyncRuleSchema>,
  ): Promise<TaskSyncRule> {
    return this.db.transaction().execute(async (tx) => {
      const project = await tx
        .selectFrom('projects')
        .select('id')
        .where('id', '=', projectId)
        .forUpdate()
        .executeTakeFirst();
      if (project === undefined) throw new NotFoundException('Project not found');
      const tracker = await tx
        .selectFrom('project_issue_trackers')
        .select('id')
        .where('project_id', '=', projectId)
        .executeTakeFirst();
      if (tracker === undefined) {
        throw new ConflictException('Link an issue tracker to the project first');
      }
      const { count } = await tx
        .selectFrom('task_sync_rules')
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .where('project_id', '=', projectId)
        .executeTakeFirstOrThrow();
      if (Number(count) >= MAX_TASK_SYNC_RULES_PER_PROJECT) {
        throw new ConflictException(
          `A project keeps at most ${String(MAX_TASK_SYNC_RULES_PER_PROJECT)} rules`,
        );
      }
      const row = await tx
        .insertInto('task_sync_rules')
        .values({
          project_id: projectId,
          name: input.name,
          enabled: input.enabled,
          label: input.label,
          assignee: input.assignee,
          agent: JSON.stringify(input.agent),
          instructions: input.instructions,
          comment_on_start: input.writeBack.commentOnStart,
          comment_on_pull_request: input.writeBack.commentOnPullRequest,
          close_on_merge: input.writeBack.closeOnMerge,
          done_status: input.writeBack.doneStatus,
          poll_minutes: input.pollMinutes,
          created_by: user.id,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      return toRule(row);
    });
  }

  /**
   * Changes a rule. The editor becomes the account its sessions run as, and
   * the rule is polled at once.
   *
   * @param user - Project admin.
   * @param projectId - Project id.
   * @param ruleId - Rule id.
   * @param input - Fields to change.
   * @returns The rule.
   * @throws NotFoundException when the rule is not the project's.
   */
  async updateRule(
    user: Me,
    projectId: string,
    ruleId: string,
    input: z.output<typeof UpdateTaskSyncRuleSchema>,
  ): Promise<TaskSyncRule> {
    const row = await this.db
      .updateTable('task_sync_rules')
      .set({
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
        ...(input.label === undefined ? {} : { label: input.label }),
        ...(input.assignee === undefined ? {} : { assignee: input.assignee }),
        ...(input.agent === undefined ? {} : { agent: JSON.stringify(input.agent) }),
        ...(input.instructions === undefined ? {} : { instructions: input.instructions }),
        ...(input.writeBack === undefined
          ? {}
          : {
              comment_on_start: input.writeBack.commentOnStart,
              comment_on_pull_request: input.writeBack.commentOnPullRequest,
              close_on_merge: input.writeBack.closeOnMerge,
              done_status: input.writeBack.doneStatus,
            }),
        ...(input.pollMinutes === undefined ? {} : { poll_minutes: input.pollMinutes }),
        created_by: user.id,
        updated_at: sql<Date>`now()`,
        next_poll_at: sql<Date>`now()`,
      })
      .where('id', '=', ruleId)
      .where('project_id', '=', projectId)
      .returningAll()
      .executeTakeFirst();
    if (row === undefined) throw new NotFoundException('Rule not found');
    return toRule(row);
  }

  /**
   * Deletes a rule and its synced issues; their sessions stay.
   *
   * @param projectId - Project id.
   * @param ruleId - Rule id.
   * @throws NotFoundException when the rule is not the project's.
   */
  async deleteRule(projectId: string, ruleId: string): Promise<void> {
    const deleted = await this.db
      .deleteFrom('task_sync_rules')
      .where('id', '=', ruleId)
      .where('project_id', '=', projectId)
      .returning('id')
      .executeTakeFirst();
    if (deleted === undefined) throw new NotFoundException('Rule not found');
  }

  /**
   * Polls a rule now and runs a pass.
   *
   * @param projectId - Project id.
   * @param ruleId - Rule id.
   * @returns The rule after the poll.
   * @throws NotFoundException when the rule is not the project's.
   */
  async syncNow(projectId: string, ruleId: string): Promise<TaskSyncRule> {
    const due = await this.db
      .updateTable('task_sync_rules')
      .set({ next_poll_at: sql<Date>`now()` })
      .where('id', '=', ruleId)
      .where('project_id', '=', projectId)
      .returning('id')
      .executeTakeFirst();
    if (due === undefined) throw new NotFoundException('Rule not found');
    await this.tick();
    const row = await this.db
      .selectFrom('task_sync_rules')
      .selectAll()
      .where('id', '=', ruleId)
      .executeTakeFirstOrThrow();
    return toRule(row);
  }

  /**
   * Retries a synced issue: a failed launch starts again, a failed or
   * refused write-back is tried again (clearing read-only).
   *
   * @param projectId - Project id.
   * @param itemId - Synced issue id.
   * @returns The synced issue after the pass.
   * @throws NotFoundException when it is not the project's.
   */
  async retry(projectId: string, itemId: string): Promise<TaskSyncItem> {
    const row = await this.db
      .updateTable('task_sync_items')
      .set((eb) => ({
        status: eb
          .case()
          .when('status', '=', 'failed')
          .then(sql<'queued'>`'queued'`)
          .else(eb.ref('status'))
          .end(),
        read_only: false,
        error_code: null,
        error_message: null,
        error_at: null,
        attempts: 0,
        next_attempt_at: sql<Date>`now()`,
        updated_at: sql<Date>`now()`,
      }))
      .where('id', '=', itemId)
      .where('project_id', '=', projectId)
      .returning('id')
      .executeTakeFirst();
    if (row === undefined) throw new NotFoundException('Synced issue not found');
    await this.tick();
    return toItem(
      await this.db
        .selectFrom('task_sync_items')
        .selectAll()
        .where('id', '=', itemId)
        .executeTakeFirstOrThrow(),
    );
  }

  /**
   * Takes a GitHub `issues` delivery (already signature-checked) as a hint:
   * the enabled rules of the projects linked to that repository's issues are
   * polled now. Nothing in the payload reaches a prompt or an event; the
   * issues are read again from GitHub.
   *
   * @param payload - The parsed delivery.
   * @returns The number of rules made due.
   */
  async githubIssueHint(payload: unknown): Promise<number> {
    const parsed = GitHubIssueHintSchema.safeParse(payload);
    if (!parsed.success || !['opened', 'labeled', 'reopened'].includes(parsed.data.action)) {
      return 0;
    }
    const hint = parsed.data;
    const repository = `${hint.repository.owner.login}/${hint.repository.name}`.toLowerCase();
    const projects = await this.db
      .selectFrom('projects')
      .innerJoin('project_issue_trackers', 'project_issue_trackers.project_id', 'projects.id')
      .select('projects.id')
      .where('project_issue_trackers.provider', '=', 'github')
      .where(
        sql<string>`lower(regexp_replace(projects.repo_url, '(\\.git)?/*$', ''))`,
        'like',
        `%/${repository.replace(/[\\%_]/g, (c) => `\\${c}`)}`,
      )
      .execute();
    if (projects.length === 0) return 0;
    const ids = projects.map(({ id }) => id);
    const due = await this.db
      .updateTable('task_sync_rules')
      .set({ next_poll_at: sql<Date>`now()` })
      .where('enabled', '=', true)
      .where('project_id', 'in', ids)
      .returning('id')
      .execute();
    // Durable before the delivery is accepted: a job per project reads the
    // issue again from GitHub and records the automation event, retried
    // while GitHub fails.
    const action = hint.action;
    if (hint.issue !== undefined && (action === 'opened' || action === 'labeled')) {
      const reference = `${String(hint.issue.number)}:${String(hint.issue.id)}`;
      for (const projectId of ids) {
        await this.jobs.send('task_sync.issue_event', {
          projectId,
          reference,
          action,
          label: hint.label?.name ?? null,
        });
      }
    }
    if (due.length > 0) {
      void this.tick().catch((error: unknown) => {
        this.logger.warn('task sync pass failed', { error: String(error) });
      });
    }
    return due.length;
  }

  /**
   * Records `issue.opened` or `issue.labeled` from an issue read again from
   * GitHub; a label the issue no longer carries records nothing.
   * @param projectId - Project linked to the repository.
   * @param reference - GitHub issue reference (`number:id`).
   * @param action - The delivery's action.
   * @param label - The label of a `labeled` delivery, or null.
   */
  private async recordGitHubIssue(
    projectId: string,
    reference: string,
    action: string,
    label: string | null,
  ): Promise<void> {
    const link = await this.trackerOf(projectId);
    if (link === null || link.tracker.provider !== 'github') return;
    const kind = action === 'opened' ? 'issue.opened' : 'issue.labeled';
    if (kind === 'issue.labeled' && label === null) return;
    const issue = await this.trackers.use(
      link.tracker,
      link.project,
      (client): Promise<TrackerIssueDetail | null> =>
        client.detail === undefined
          ? Promise.resolve(null)
          : client.detail(reference, AbortSignal.timeout(TRACKER_TIMEOUT_MS)),
    );
    if (issue === null) return;
    if (
      kind === 'issue.labeled' &&
      !issue.labels.some((name) => name.toLowerCase() === label?.toLowerCase())
    ) {
      return;
    }
    await this.db.transaction().execute((tx) =>
      this.events.recordIssue(tx, projectId, {
        kind,
        tracker: 'github',
        trackerId: link.tracker.id,
        issue: { id: issue.id, key: issue.key, title: issue.title, url: issue.url },
        label: kind === 'issue.labeled' ? label : null,
      }),
    );
  }

  /**
   * Polls the rules whose time came, leasing each until its next poll.
   * @param signal - Ends the pass when the server stops.
   */
  private async pollDueRules(signal: AbortSignal): Promise<void> {
    const rules = await this.db
      .updateTable('task_sync_rules')
      .set({
        next_poll_at: sql<Date>`now() + poll_minutes * interval '1 minute'`,
      })
      .where('id', 'in', (eb) =>
        eb
          .selectFrom('task_sync_rules')
          .select('id')
          .where('enabled', '=', true)
          .where('next_poll_at', '<=', sql<Date>`now()`)
          .orderBy('next_poll_at')
          .limit(BATCH)
          .forUpdate()
          .skipLocked(),
      )
      .returningAll()
      .execute();
    for (const rule of rules) {
      if (signal.aborted) return;
      await this.pollRule(rule, signal);
    }
  }

  /**
   * Lists a rule's issues and takes in the new ones.
   * @param rule - The leased rule.
   * @param signal - Ends the poll when the server stops.
   */
  private async pollRule(rule: TaskSyncRuleRow, signal: AbortSignal): Promise<void> {
    const link = await this.trackerOf(rule.project_id);
    if (link === null) {
      await this.ruleError(rule.id, {
        code: 'tracker_missing',
        message: 'The project has no issue tracker linked.',
      });
      return;
    }
    let issues: LabeledTrackerIssue[];
    try {
      issues = await this.trackers.use(link.tracker, link.project, (client) =>
        this.listLabeled(
          client,
          rule.label,
          AbortSignal.any([signal, AbortSignal.timeout(TRACKER_TIMEOUT_MS)]),
        ),
      );
    } catch (error) {
      await this.ruleError(rule.id, trackerProblem(error));
      return;
    }
    const matched = issues
      .filter((issue) => taskSyncMatches(rule, issue))
      .slice(0, MAX_ISSUES_PER_POLL);
    await this.db.transaction().execute(async (tx) => {
      for (const issue of matched) {
        const inserted = await tx
          .insertInto('task_sync_items')
          .values({
            rule_id: rule.id,
            project_id: rule.project_id,
            tracker_id: link.tracker.id,
            issue_id: issue.id.slice(0, 200),
            issue_key: secrets.redact(issue.key).slice(0, 200),
            issue_title: secrets.redact(issue.title).slice(0, 500),
            issue_url: secrets.redact(issue.url).slice(0, 2000),
          })
          .onConflict((conflict) => conflict.columns(['rule_id', 'issue_id']).doNothing())
          .returning('id')
          .executeTakeFirst();
        if (inserted === undefined) continue;
        await this.events.recordIssue(tx, rule.project_id, {
          kind: 'issue.labeled',
          tracker: link.tracker.provider,
          trackerId: link.tracker.id,
          issue: { id: issue.id, key: issue.key, title: issue.title, url: issue.url },
          label: rule.label,
        });
      }
      await tx
        .updateTable('task_sync_rules')
        .set({
          last_polled_at: sql<Date>`now()`,
          last_error_code: null,
          last_error_message: null,
          last_error_at: null,
        })
        .where('id', '=', rule.id)
        .execute();
    });
  }

  private async listLabeled(
    client: IssueTrackerProvider,
    label: string,
    signal: AbortSignal,
  ): Promise<LabeledTrackerIssue[]> {
    if (client.listLabeled === undefined) {
      throw new ConflictException('This tracker cannot list issues by label');
    }
    return client.listLabeled(label, signal);
  }

  /** Launches the queued issues whose time came. */
  private async launchQueued(): Promise<void> {
    const items = await this.lease((eb) => eb('task_sync_items.status', '=', 'queued'), LEASE_MS);
    for (const item of items) await this.launch(item);
  }

  /**
   * Leases due synced issues for this server.
   *
   * @param which - Filter on the item and its rule.
   * @param leaseMs - How long other servers skip them.
   * @returns The leased rows.
   */
  private lease(
    which: (
      eb: ExpressionBuilder<Database, 'task_sync_items' | 'task_sync_rules'>,
    ) => Expression<SqlBool>,
    leaseMs: number,
  ): Promise<TaskSyncItemRow[]> {
    return this.db
      .updateTable('task_sync_items')
      .set({
        next_attempt_at: sql<Date>`now() + ${leaseMs} * interval '1 millisecond'`,
      })
      .where('id', 'in', (eb) =>
        eb
          .selectFrom('task_sync_items')
          .innerJoin('task_sync_rules', 'task_sync_rules.id', 'task_sync_items.rule_id')
          .select('task_sync_items.id')
          .where('task_sync_rules.enabled', '=', true)
          .where('task_sync_items.next_attempt_at', '<=', sql<Date>`now()`)
          .where(which)
          .orderBy('task_sync_items.next_attempt_at')
          .limit(BATCH)
          .forUpdate('task_sync_items')
          .skipLocked(),
      )
      .returningAll()
      .execute();
  }

  /**
   * Creates the session of a queued issue, through the usual session creation.
   * @param item - The leased synced issue.
   */
  private async launch(item: TaskSyncItemRow): Promise<void> {
    const rule = await this.db
      .selectFrom('task_sync_rules')
      .selectAll()
      .where('id', '=', item.rule_id)
      .executeTakeFirst();
    if (rule === undefined) return;
    if (rule.created_by === null) {
      await this.itemFailed(item.id, {
        code: 'session_not_created',
        message: 'The rule’s author was deleted. Save the rule again to run it as yourself.',
      });
      return;
    }
    const link = await this.trackerOf(rule.project_id);
    if (link?.tracker.id !== item.tracker_id) {
      await this.itemFailed(item.id, {
        code: 'tracker_missing',
        message: 'The project’s issue tracker changed.',
      });
      return;
    }
    let body: string;
    try {
      // Read again in the current scope, with labels and assignees when the
      // tracker gives them: the rule may have changed since the issue queued.
      const issue = await this.trackers.use(
        link.tracker,
        link.project,
        (client): Promise<TrackerIssue | TrackerIssueDetail | null> =>
          client.detail === undefined
            ? client.get(item.issue_id, AbortSignal.timeout(TRACKER_TIMEOUT_MS))
            : client.detail(item.issue_id, AbortSignal.timeout(TRACKER_TIMEOUT_MS)),
      );
      if (issue !== null && 'labels' in issue && !taskSyncMatches(rule, issue)) {
        // No longer a match: forget it, so a later poll can take it again.
        await this.db
          .deleteFrom('task_sync_items')
          .where('id', '=', item.id)
          .where('status', '=', 'queued')
          .execute();
        return;
      }
      if (issue === null) {
        await this.itemFailed(item.id, {
          code: 'tracker_unreachable',
          message: 'The issue no longer exists in the tracker.',
        });
        return;
      }
      body = issue.body;
    } catch (error) {
      await this.itemRetryLater(item, trackerProblem(error));
      return;
    }
    const text = taskSyncPrompt(rule.instructions, {
      tracker: link.tracker.provider,
      key: item.issue_key,
      title: item.issue_title,
      url: item.issue_url,
      body,
    });
    const author = rule.created_by;
    try {
      const request = CreateSessionRequestSchema.parse({
        name: sessionSlug(`${item.issue_key} ${item.issue_title}`),
        title: item.issue_title.slice(0, MAX_SESSION_TITLE_LENGTH) || item.issue_key,
        role: 'worker',
        projectId: rule.project_id,
      });
      await this.sessions.create({ id: author }, request, rule.agent, {
        after: async (tx, { sessionId, sandboxId }) => {
          // The rule must be the one the prompt was written from.
          const current = await tx
            .selectFrom('task_sync_rules')
            .select(['enabled', 'updated_at'])
            .where('id', '=', rule.id)
            .forShare()
            .executeTakeFirst();
          if (
            current === undefined ||
            !current.enabled ||
            current.updated_at.getTime() !== rule.updated_at.getTime()
          ) {
            throw new RuleChanged();
          }
          const claimed = await tx
            .updateTable('task_sync_items')
            .set({
              status: 'started',
              session_id: sessionId,
              error_code: null,
              error_message: null,
              error_at: null,
              attempts: 0,
              next_attempt_at: sql<Date>`now()`,
              updated_at: sql<Date>`now()`,
            })
            .where('id', '=', item.id)
            .where('status', '=', 'queued')
            .returning('id')
            .executeTakeFirst();
          if (claimed === undefined) throw new AlreadyLaunched();
          await this.commands.enqueue(tx, sandboxId, {
            kind: 'session.prompt',
            sessionId,
            text,
            authorId: author,
          });
        },
      });
    } catch (error) {
      if (error instanceof AlreadyLaunched) return;
      if (error instanceof RuleChanged) {
        // Evaluated again with the current rule at the next pass.
        await this.db
          .updateTable('task_sync_items')
          .set({ next_attempt_at: sql<Date>`now()` })
          .where('id', '=', item.id)
          .where('status', '=', 'queued')
          .execute();
        return;
      }
      if (!(error instanceof HttpException)) throw error;
      await this.itemFailed(item.id, {
        code: 'session_not_created',
        message: secrets.redact(error.message).slice(0, MAX_TASK_SYNC_ERROR_LENGTH),
      });
    }
  }

  /**
   * Follows started issues: the start comment, the pull request, the merge.
   * @param signal - Ends the pass when the server stops.
   */
  private async followStarted(signal: AbortSignal): Promise<void> {
    const items = await this.lease(
      (eb) =>
        eb.or([
          eb('task_sync_items.status', 'in', ['started', 'pull_request']),
          eb.and([
            eb('task_sync_items.status', '=', 'merged'),
            eb('task_sync_rules.close_on_merge', '=', true),
            eb('task_sync_items.read_only', '=', false),
          ]),
          // A write still owed after the merge, whatever error the page
          // shows (Retry clears it): the final pull request comment, or a
          // start comment never written.
          eb.and([
            eb('task_sync_items.status', 'in', ['merged', 'closed']),
            eb('task_sync_items.read_only', '=', false),
            eb.or([
              eb.and([
                eb('task_sync_rules.comment_on_pull_request', '=', true),
                eb.or([
                  eb('task_sync_items.pr_comment_status', 'is', null),
                  eb(
                    'task_sync_items.pr_comment_status',
                    'not like',
                    'Pull request status: merged%',
                  ),
                ]),
              ]),
              eb.and([
                eb('task_sync_rules.comment_on_start', '=', true),
                eb('task_sync_items.start_comment_id', 'is', null),
                eb('task_sync_items.session_id', 'is not', null),
              ]),
            ]),
          ]),
        ]),
      LEASE_MS,
    );
    for (const item of items) {
      if (signal.aborted) return;
      await this.follow(item);
    }
  }

  private async follow(item: TaskSyncItemRow): Promise<void> {
    const rule = await this.db
      .selectFrom('task_sync_rules')
      .selectAll()
      .where('id', '=', item.rule_id)
      .executeTakeFirst();
    if (rule === undefined) return;
    if (item.session_id === null) {
      await this.itemFailed(item.id, { code: 'session_not_created', message: SESSION_GONE });
      return;
    }
    const pull = await this.db
      .selectFrom('pull_requests')
      .select(['state', 'url', 'checks_state'])
      .where('session_id', '=', item.session_id)
      .executeTakeFirst();
    let status = item.status;
    let pullRequestUrl = item.pull_request_url;
    if (pull?.url !== null && pull?.url !== undefined) pullRequestUrl = pull.url;
    if (pull?.state === 'merged') status = status === 'closed' ? status : 'merged';
    else if (pullRequestUrl !== null && status === 'started') status = 'pull_request';

    const link = await this.trackerOf(rule.project_id);
    let startCommentId = item.start_comment_id;
    const outcome: { problem: Problem | null; readOnly: boolean; inScope: boolean } = {
      problem: null,
      readOnly: item.read_only,
      inScope: false,
    };
    const write = async (operation: (client: IssueTrackerProvider) => Promise<void>) => {
      if (
        link === null ||
        link.tracker.id !== item.tracker_id ||
        outcome.readOnly ||
        outcome.problem !== null
      ) {
        return false;
      }
      try {
        await this.trackers.use(link.tracker, link.project, async (client) => {
          // The tracker row can stay while its scope changes (another
          // repository, a moved Jira issue): read the issue in the current
          // scope before writing, so a bare number never hits another issue.
          if (!outcome.inScope) {
            const current = await client.get(
              item.issue_id,
              AbortSignal.timeout(TRACKER_TIMEOUT_MS),
            );
            if (current === null) throw new OutOfScope();
            outcome.inScope = true;
          }
          await operation(client);
        });
        return true;
      } catch (error) {
        if (error instanceof OutOfScope) {
          outcome.problem = { code: 'write_back_denied', message: OUT_OF_SCOPE_MESSAGE };
          outcome.readOnly = true;
          return false;
        }
        outcome.problem = trackerProblem(error, 'write_back_denied');
        if (outcome.problem.code === 'write_back_denied') outcome.readOnly = true;
        return false;
      }
    };
    if (rule.comment_on_start && startCommentId === null) {
      const origin = this.config.publicOrigin;
      const text =
        origin === null
          ? `${APP_DISPLAY_NAME}: an agent started working on this issue.`
          : `${APP_DISPLAY_NAME}: an agent started working on this issue.\n${origin}/sessions/${item.session_id}`;
      await write(async (client) => {
        startCommentId = await client.writeComment(
          item.issue_id,
          null,
          text,
          AbortSignal.timeout(TRACKER_TIMEOUT_MS),
        );
      });
    }
    let prCommentId = item.pr_comment_id;
    let prCommentStatus = item.pr_comment_status;
    if (rule.comment_on_pull_request && pull?.url != null && pull.state !== null) {
      const checks =
        pull.checks_state === 'pending' ||
        pull.checks_state === 'passing' ||
        pull.checks_state === 'failing'
          ? ` (checks: ${pull.checks_state})`
          : '';
      const desired = `Pull request status: ${pull.state}${checks}\n${pull.url}`;
      if (desired !== prCommentStatus) {
        const written = await write(async (client) => {
          prCommentId = await client.writeComment(
            item.issue_id,
            prCommentId,
            desired,
            AbortSignal.timeout(TRACKER_TIMEOUT_MS),
          );
        });
        if (written) prCommentStatus = desired;
      }
    }
    if (status === 'merged' && rule.close_on_merge) {
      const closed = await write(async (client) => {
        if (client.closeIssue === undefined) {
          throw new ConflictException('This tracker cannot close issues');
        }
        await client.closeIssue(
          item.issue_id,
          rule.done_status,
          AbortSignal.timeout(TRACKER_TIMEOUT_MS),
        );
      });
      if (closed) status = 'closed';
    }
    const failure = outcome.problem;
    const readOnly = outcome.readOnly;
    await this.db
      .updateTable('task_sync_items')
      .set({
        status,
        pull_request_url: pullRequestUrl,
        start_comment_id: startCommentId,
        pr_comment_id: prCommentId,
        pr_comment_status: prCommentStatus,
        read_only: readOnly,
        ...(failure === null
          ? {
              error_code: item.read_only ? item.error_code : null,
              error_message: item.read_only ? item.error_message : null,
              error_at: item.read_only ? item.error_at : null,
              attempts: 0,
              next_attempt_at: sql<Date>`now() + ${FOLLOW_INTERVAL_MS} * interval '1 millisecond'`,
            }
          : {
              error_code: failure.code,
              error_message: failure.message,
              error_at: sql<Date>`now()`,
              attempts: item.attempts + 1,
              next_attempt_at: sql<Date>`now() + ${
                failure.code === 'write_back_denied' ? FOLLOW_INTERVAL_MS : backoff(item.attempts)
              } * interval '1 millisecond'`,
            }),
        updated_at: sql<Date>`now()`,
      })
      .where('id', '=', item.id)
      .execute();
  }

  /**
   * The project's tracker row and the project fields its provider needs.
   * @param projectId - Project id.
   * @returns The link, or null when the project has none.
   */
  private async trackerOf(projectId: string): Promise<{
    tracker: ProjectIssueTrackerRow;
    project: { repo_url: string; organization_id: string };
  } | null> {
    const row = await this.db
      .selectFrom('project_issue_trackers')
      .innerJoin('projects', 'projects.id', 'project_issue_trackers.project_id')
      .selectAll('project_issue_trackers')
      .select(['projects.repo_url', 'projects.organization_id'])
      .where('project_issue_trackers.project_id', '=', projectId)
      .executeTakeFirst();
    if (row === undefined) return null;
    const { repo_url, organization_id, ...tracker } = row;
    return { tracker, project: { repo_url, organization_id } };
  }

  private async ruleError(ruleId: string, problem: Problem): Promise<void> {
    await this.db
      .updateTable('task_sync_rules')
      .set({
        last_polled_at: sql<Date>`now()`,
        last_error_code: problem.code,
        last_error_message: problem.message,
        last_error_at: sql<Date>`now()`,
      })
      .where('id', '=', ruleId)
      .execute();
  }

  private async itemFailed(itemId: string, problem: Problem): Promise<void> {
    await this.db
      .updateTable('task_sync_items')
      .set({
        status: 'failed',
        error_code: problem.code,
        error_message: problem.message,
        error_at: sql<Date>`now()`,
        updated_at: sql<Date>`now()`,
      })
      .where('id', '=', itemId)
      .execute();
  }

  private async itemRetryLater(item: TaskSyncItemRow, problem: Problem): Promise<void> {
    await this.db
      .updateTable('task_sync_items')
      .set({
        error_code: problem.code,
        error_message: problem.message,
        error_at: sql<Date>`now()`,
        attempts: item.attempts + 1,
        next_attempt_at: sql<Date>`now() + ${backoff(item.attempts)} * interval '1 millisecond'`,
        updated_at: sql<Date>`now()`,
      })
      .where('id', '=', item.id)
      .execute();
  }
}
