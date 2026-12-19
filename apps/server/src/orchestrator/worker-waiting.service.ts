import { projectMembership } from '../organizations/resource-membership.js';
import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import {
  isTerminalSessionStatus,
  MAX_SESSION_TITLE_LENGTH,
  type PromptSource,
  queuedPrompts,
  type RunnerCommand,
  sessionDisplayTitle,
  type SessionEvent,
} from '@app/protocol';
import { sql } from 'kysely';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { DATABASE, type Db, type Tx } from '../db/database.js';
import { pendingSessionPermissions } from '../events/pending-permissions.js';
import { CommandsService } from '../sessions/commands.service.js';
import { selectSessions, type SessionSummaryRow } from '../sessions/session-query.js';
import { ORCHESTRATOR_PROMPTS_CAPABILITY, workerWaitingText } from './orchestrator-prompts.js';
import { WORKER_WAIT_NOTIFICATIONS, type WorkerWaitNotifications } from './worker-notifications.js';
import {
  type FoldedEvent,
  foldWorkerWait,
  INITIAL_WORKER_FOLD,
  type WorkerFoldState,
  type WorkerWait,
} from './worker-waiting.js';

/** How often every worker with a parent is checked again, whatever the signals said. */
const SWEEP_INTERVAL_MS = 30_000;
/** Most workers one sweep schedules; the next sweep takes the rest. */
const SWEEP_BATCH = 500;
/** Events of a worker folded per query. */
const FOLD_PAGE = 5_000;
/** Most session ids remembered as "has no parent" before the memory is reset. */
const MAX_UNWATCHED = 10_000;

/** Event types whose payload the fold reads (`fatal`, `stopReason`, the request's ids). */
const FOLDED_PAYLOAD_TYPES = [
  'agent.error',
  'worker.activity',
  'turn.completed',
  'permission.requested',
  'permission.resolved',
  'session.failed',
] as const;

/** Event types that decide which prompts are still queued (`queuedPrompts`). */
const QUEUE_EVENT_TYPES = [
  'user.message',
  'turn.started',
  'prompt.cancelled',
  'prompt.edited',
  'prompts.reordered',
  'session.recovering',
  'session.detached',
  'session.stopped',
  'session.crashed',
  'session.failed',
] as const satisfies readonly SessionEvent['type'][];

/**
 * The link between a waiting worker and its orchestrator: tells an
 * orchestrator session about a worker it created that no longer goes on by
 * itself, with a prompt whose source is `worker_waiting`.
 *
 * @remarks
 * The EventBus only says "this session changed". Everything else is read
 * from Postgres: the worker's new events are folded from where the last
 * fold stopped (`orchestrator_worker_cursors`), so a change is seen once,
 * whether the signal came, came twice, or was lost with a restart (a sweep
 * at start and every 30 s finds the workers whose log is ahead of their
 * cursor). The prompt and the cursor are written in one transaction.
 *
 * A change is told once, and only when all of this holds, else it is
 * dropped: the parent is an orchestrator session of the same project and
 * owner that accepts prompts; its runner announced `orchestrator.prompts`;
 * no notice about the same worker is still queued there; and, for a worker
 * that became idle, it has no prompt queued (it goes on by itself).
 *
 * The server writes no event: its part is a `session.prompt` command, which
 * the orchestrator's runner turns into a `user.message` of its own log.
 */
@Injectable()
export class WorkerWaitingService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger: JsonLogger;
  private unsubscribe: (() => void) | null = null;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  /** Sessions to check, in arrival order; a session waits here once. */
  private readonly pending = new Set<string>();
  private draining: Promise<void> | null = null;
  /**
   * Sessions seen without a parent. A parent is given at creation and never
   * later, so this only saves a read per signal; the sweep does not use it.
   */
  private readonly unwatched = new Set<string>();

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(CommandsService) private readonly commands: CommandsService,
    @Inject(WORKER_WAIT_NOTIFICATIONS) private readonly notifications: WorkerWaitNotifications,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('worker-waiting');
  }

  /** Starts following session changes, and checks what changed while no server ran. */
  onApplicationBootstrap(): void {
    this.unsubscribe = this.bus.subscribe('session.changed', ({ sessionId }) => {
      this.schedule(sessionId);
    });
    this.timer = setInterval(() => void this.sweep(), SWEEP_INTERVAL_MS);
    this.timer.unref();
    void this.sweep();
  }

  /** Stops following changes and waits for the check in progress. */
  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    this.unsubscribe?.();
    if (this.timer !== null) clearInterval(this.timer);
    this.pending.clear();
    await this.draining;
  }

  /**
   * Schedules a check of every worker with a parent whose log is ahead of
   * its cursor: what a lost signal or a restart left behind.
   *
   * @remarks
   * Public for tests. Errors are logged: the next sweep tries again.
   */
  async sweep(): Promise<void> {
    if (this.stopped) return;
    try {
      const rows = await this.db
        .selectFrom('sessions as worker')
        .leftJoin('orchestrator_worker_cursors as cursor', 'cursor.worker_session_id', 'worker.id')
        .select('worker.id')
        .where('worker.parent_session_id', 'is not', null)
        .where('worker.role', '=', 'worker')
        .where((eb) =>
          eb.or([
            eb('cursor.worker_session_id', 'is', null),
            eb('cursor.checked_seq', '<', eb.ref('worker.last_seq')),
          ]),
        )
        .limit(SWEEP_BATCH)
        .execute();
      for (const row of rows) this.schedule(row.id, true);
    } catch (error) {
      this.logger.warn('worker sweep failed', { error: String(error) });
    }
  }

  /**
   * Waits until every scheduled check is done. For tests.
   *
   * @returns When nothing is scheduled any more.
   */
  async idle(): Promise<void> {
    while (this.draining !== null) await this.draining;
  }

  private schedule(sessionId: string, known = false): void {
    if (this.stopped || (!known && this.unwatched.has(sessionId))) return;
    this.pending.add(sessionId);
    // `drain` always awaits before it ends (a session was just added), so
    // its own reset below never runs before this assignment.
    this.draining ??= this.drain();
  }

  /** Checks the scheduled sessions one at a time: a bounded load on the database. */
  private async drain(): Promise<void> {
    try {
      for (;;) {
        const next = this.pending.values().next();
        if (next.done === true || this.stopped) return;
        this.pending.delete(next.value);
        try {
          const sandboxId = await this.check(next.value);
          if (sandboxId !== null) this.commands.notify(sandboxId);
        } catch (error) {
          // The cursor did not move: the next signal or sweep checks again.
          this.logger.warn('worker check failed', { sessionId: next.value, error: String(error) });
        }
      }
    } finally {
      // In the same tick as the emptiness check: a session scheduled next
      // starts a new drain.
      this.draining = null;
    }
  }

  /**
   * Folds a worker's new events and, when it started to wait, queues the
   * notice for its orchestrator.
   *
   * @param sessionId - A session that changed.
   * @returns The sandbox of the orchestrator when a notice was queued, else null.
   */
  private async check(sessionId: string): Promise<string | null> {
    const seen = await this.db
      .selectFrom('sessions')
      .select(['parent_session_id', 'role'])
      .where('id', '=', sessionId)
      .executeTakeFirst();
    if (seen === undefined) return null;
    if (seen.parent_session_id === null || seen.role !== 'worker') {
      if (this.unwatched.size >= MAX_UNWATCHED) this.unwatched.clear();
      this.unwatched.add(sessionId);
      return null;
    }
    return this.db.transaction().execute(async (tx) => {
      // One check of a worker at a time, on every server instance.
      const key = `orch.orchestrator.worker:${sessionId}`;
      await sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(tx);
      const worker = await selectSessions(tx)
        .where('sessions.id', '=', sessionId)
        .executeTakeFirst();
      if (worker === undefined) return null;
      const cursor = await tx
        .selectFrom('orchestrator_worker_cursors')
        .selectAll()
        .where('worker_session_id', '=', sessionId)
        .executeTakeFirst();
      if (cursor !== undefined && cursor.checked_seq >= worker.last_seq) return null;
      let state: WorkerFoldState = INITIAL_WORKER_FOLD;
      if (cursor !== undefined) {
        const pendingPermissionIds =
          cursor.status === 'waiting_permission' || cursor.status === 'running'
            ? await pendingSessionPermissions(tx, sessionId, cursor.checked_seq)
            : new Set<string>();
        state = {
          checkedSeq: cursor.checked_seq,
          status: pendingPermissionIds.size > 0 ? 'waiting_permission' : cursor.status,
          activity:
            pendingPermissionIds.size > 0 && cursor.activity !== 'blocked'
              ? 'needs_input'
              : cursor.activity,
          pendingPermissionIds,
          recovering:
            cursor.status === 'provisioning' &&
            (await this.recoveringAt(tx, sessionId, cursor.checked_seq)),
        };
      }
      if (state.checkedSeq >= worker.last_seq) return null;
      let wait: WorkerWait | null = null;
      while (state.checkedSeq < worker.last_seq) {
        const events = await this.eventsAfter(tx, sessionId, state.checkedSeq, worker.last_seq);
        if (events.length === 0) break;
        ({ state, wait } = foldWorkerWait(state, wait, events));
      }
      await tx
        .insertInto('orchestrator_worker_cursors')
        .values({
          worker_session_id: sessionId,
          checked_seq: state.checkedSeq,
          status: state.status,
          activity: state.activity,
        })
        .onConflict((conflict) =>
          conflict.column('worker_session_id').doUpdateSet({
            checked_seq: state.checkedSeq,
            status: state.status,
            activity: state.activity,
          }),
        )
        .execute();
      if (wait === null || worker.activity !== state.activity) return null;
      if (wait.reason !== 'failed' && (await this.commands.findDetach(tx, worker.id))) {
        return null;
      }
      return this.tell(tx, worker, wait);
    });
  }

  /**
   * Queues the `worker_waiting` prompt for the worker's orchestrator, when
   * every condition holds.
   *
   * @param tx - The transaction that moves the worker's cursor.
   * @param worker - The worker that waits.
   * @param wait - Why, and since which event.
   * @returns The orchestrator's sandbox when the prompt was queued, else null.
   */
  private async tell(tx: Tx, worker: SessionSummaryRow, wait: WorkerWait): Promise<string | null> {
    if (worker.parent_session_id === null) return null;
    const parent = await selectSessions(tx)
      .where('sessions.id', '=', worker.parent_session_id)
      .executeTakeFirst();
    if (
      parent === undefined ||
      parent.role !== 'orchestrator' ||
      parent.owner_id !== worker.owner_id ||
      parent.project_id === null ||
      parent.project_id !== worker.project_id ||
      parent.sandbox_id === null ||
      parent.status === 'stopping' ||
      isTerminalSessionStatus(parent.status)
    ) {
      return null;
    }
    const project = await tx
      .selectFrom('projects')
      .select('id')
      .where('id', '=', parent.project_id)
      .where(projectMembership(parent.owner_id))
      .executeTakeFirst();
    if (project === undefined || (await this.commands.findDetach(tx, parent.id))) return null;
    const sandbox = await tx
      .selectFrom('sandboxes')
      .select('runner_capabilities')
      .where('id', '=', parent.sandbox_id)
      .executeTakeFirst();
    if (sandbox?.runner_capabilities.includes(ORCHESTRATOR_PROMPTS_CAPABILITY) !== true) {
      return null;
    }
    // Idle with a prompt queued: the worker goes on by itself.
    if (wait.reason === 'idle' && (await this.queuedSources(tx, worker.id)).length > 0) return null;
    if (wait.reason === 'idle' && sandbox.runner_capabilities.includes('worker.updates')) {
      const report = await tx
        .selectFrom('worker_reports')
        .select('id')
        .where('session_id', '=', worker.id)
        .where('delivery_target_id', '=', parent.id)
        .where('state', 'in', ['done', 'blocked', 'needs_input', 'stuck'])
        .where(
          'seq',
          '>',
          sql<number>`coalesce((
          select max(seq) from session_events
          where session_id = ${worker.id} and type = 'turn.started' and seq < ${wait.event.seq}
        ), 0)`,
        )
        .executeTakeFirst();
      if (report !== undefined) return null;
    }
    const noticed = (source: PromptSource | null): boolean =>
      source?.kind === 'worker_waiting' && source.sessionId === worker.id;
    if ((await this.queuedSources(tx, parent.id)).some(noticed)) return null;
    const notificationId =
      wait.reason === 'needs_input' && wait.event.type === 'permission.requested'
        ? await this.notifications.needsInputNotificationId(tx, {
            workerSessionId: worker.id,
            ownerId: worker.owner_id,
            turnId: wait.event.payload.turnId,
            requestId: wait.event.payload.requestId,
          })
        : null;
    const title = sessionDisplayTitle(worker).slice(0, MAX_SESSION_TITLE_LENGTH);
    const initialPromptFailed =
      worker.orchestrator_initial_prompt_id !== null &&
      wait.event.type === 'session.failed' &&
      wait.event.payload.reason === 'protocol_error';
    const result = await this.commands.tryEnqueuePrompt(tx, parent.sandbox_id, {
      kind: 'session.prompt',
      sessionId: parent.id,
      text: workerWaitingText(wait.reason, title, worker.id, {
        initialPromptFailed,
        bufferRecovered: wait.event.type === 'session.ready',
      }),
      source: {
        kind: 'worker_waiting',
        sessionId: worker.id,
        title,
        reason: wait.reason,
        notificationId,
      },
    });
    return 'commandId' in result ? parent.sandbox_id : null;
  }

  /**
   * Lists the sources of the prompts a session has not started yet: those
   * its runner accepted and queued, and those still waiting to be delivered.
   *
   * @param tx - Open transaction.
   * @param sessionId - The session.
   * @returns One entry per prompt; null for a prompt the user typed.
   */
  private async queuedSources(tx: Tx, sessionId: string): Promise<(PromptSource | null)[]> {
    const commands = await tx
      .selectFrom('runner_commands')
      .select('command')
      .where('session_id', '=', sessionId)
      .where('kind', '=', 'session.prompt')
      .where('status', '=', 'pending')
      .execute();
    const undelivered = commands.map((row) => {
      const command = row.command as Extract<RunnerCommand, { kind: 'session.prompt' }>;
      return command.source ?? null;
    });
    const rows = await tx
      .selectFrom('session_events')
      .select([
        'seq',
        'type',
        'created_at',
        // The queue is told from ids and sources: the texts are not read.
        sql`payload - '{text,attachments}'::text[]`.as('payload'),
      ])
      .where('session_id', '=', sessionId)
      .where('type', 'in', QUEUE_EVENT_TYPES)
      .orderBy('seq')
      .execute();
    const accepted = queuedPrompts(
      rows.map(
        (row) =>
          ({
            seq: row.seq,
            type: row.type,
            payload: row.payload,
            ts: row.created_at.toISOString(),
          }) as SessionEvent,
      ),
    ).map((prompt) => prompt.source);
    return [...undelivered, ...accepted];
  }

  private async recoveringAt(tx: Tx, sessionId: string, seq: number): Promise<boolean> {
    const boundary = await tx
      .selectFrom('session_events')
      .select('type')
      .where('session_id', '=', sessionId)
      .where('seq', '<=', seq)
      .where('type', 'in', [
        'session.created',
        'session.restarted',
        'session.recovering',
        'session.ready',
      ])
      .orderBy('seq', 'desc')
      .executeTakeFirst();
    return boundary?.type === 'session.recovering';
  }

  private async eventsAfter(
    tx: Tx,
    sessionId: string,
    after: number,
    upTo: number,
  ): Promise<FoldedEvent[]> {
    const rows = await tx
      .selectFrom('session_events')
      .select([
        'seq',
        'type',
        sql`case when type in (${sql.join(FOLDED_PAYLOAD_TYPES)})
          then payload else '{}'::jsonb end`.as('payload'),
      ])
      .where('session_id', '=', sessionId)
      .where('seq', '>', after)
      .where('seq', '<=', upTo)
      .orderBy('seq')
      .limit(FOLD_PAGE)
      .execute();
    return rows as FoldedEvent[];
  }
}
