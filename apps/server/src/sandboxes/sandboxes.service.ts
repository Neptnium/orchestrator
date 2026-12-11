import { setTimeout as sleep } from 'node:timers/promises';
import { Inject, Injectable } from '@nestjs/common';
import {
  isTerminalSessionStatus,
  SERVER_EVENT_TYPES,
  type SandboxStatus,
  type SessionEvent,
} from '@app/protocol';
import { sql } from 'kysely';
import type { Job } from 'pg-boss';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { hashToken, randomToken } from '../common/crypto.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type Tx } from '../db/database.js';
import type { SandboxRow } from '../db/schema.js';
import { EventLogService } from '../events/event-log.service.js';
import { type JobPayloads, JobsService } from '../jobs/jobs.service.js';
import { CommandsService } from '../sessions/commands.service.js';
import {
  SANDBOX_PROVIDER,
  type SandboxProvider,
  type SandboxState,
} from '../sandbox/sandbox-provider.js';

/** Sandbox statuses in which a container is expected to be alive. */
const LIVE_STATUSES = ['starting', 'running'] as const;

/** Sandbox statuses in which a runner may authenticate. */
const RUNNER_STATUSES = ['provisioning', 'starting', 'running', 'stopping'] as const;

/**
 * Sandbox lifecycle: provisioning, stopping, crash detection and runner
 * connection state.
 *
 * @remarks
 * Every transition is a database update guarded by the expected current
 * status, so concurrent paths (a stop job and the crash monitor, a retried
 * provisioning job) cannot both win.
 */
@Injectable()
export class SandboxesService {
  private readonly logger: JsonLogger;
  private monitorTimer: NodeJS.Timeout | null = null;
  private monitorRunning = false;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(SANDBOX_PROVIDER) private readonly provider: SandboxProvider,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(EventLogService) private readonly eventLog: EventLogService,
    @Inject(CommandsService) private readonly commands: CommandsService,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('sandboxes');
  }

  /**
   * Registers job handlers, clears stale connection flags and starts the crash monitor.
   *
   * @remarks
   * Clearing `runner_connected` at startup is correct for a single server
   * instance; with several instances the flag must become per-instance.
   */
  async start(): Promise<void> {
    await this.db.updateTable('sandboxes').set({ runner_connected: false }).execute();
    await this.jobs.work('sandbox.provision', (data, job) => this.provision(data, job));
    await this.jobs.work('sandbox.stop', (data) => this.stopForSession(data));
    this.monitorTimer = setInterval(
      () => void this.monitorTick(),
      this.config.sandbox.monitorIntervalMs,
    );
  }

  /** Stops the crash monitor. */
  stop(): void {
    if (this.monitorTimer !== null) clearInterval(this.monitorTimer);
    this.monitorTimer = null;
  }

  /**
   * Counts sandboxes that are not terminal, for the concurrency limit.
   *
   * @param db - Connection or transaction.
   * @returns Number of active sandboxes.
   */
  async countActive(db: Db | Tx = this.db): Promise<number> {
    const row = await db
      .selectFrom('sandboxes')
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('status', 'not in', ['stopped', 'crashed', 'failed'])
      .executeTakeFirstOrThrow();
    return Number(row.count);
  }

  /**
   * Job handler: creates and starts the sandbox's container.
   *
   * @param data - Job payload.
   * @param job - pg-boss job (for the retry count).
   * @throws Error to let pg-boss retry, while retries remain.
   */
  async provision(data: JobPayloads['sandbox.provision'], job: Job<unknown>): Promise<void> {
    const { sandboxId } = data;
    const sandbox = await this.find(sandboxId);
    if (sandbox?.status !== 'provisioning') return;
    const token = randomToken();
    const runnerEnv: Record<string, string> = {
      ...this.config.sandbox.runnerEnv,
      ORCH_SERVER_URL: this.config.sandbox.runnerServerUrl,
      ORCH_SANDBOX_ID: sandboxId,
      ORCH_RUNNER_TOKEN: token,
      ...(await this.agentEnv(sandboxId)),
    };
    try {
      // A previous attempt may have created a container with another token.
      await this.provider.remove(sandboxId, { removeVolume: false });
      const handle = await this.provider.create({
        sandboxId,
        image: sandbox.image,
        env: runnerEnv,
        resources: {
          cpus: this.config.sandbox.cpus,
          memoryBytes: this.config.sandbox.memoryBytes,
          pidsLimit: this.config.sandbox.pidsLimit,
        },
      });
      const updated = await this.db
        .updateTable('sandboxes')
        .set({
          provider_ref: handle.providerRef,
          volume_ref: handle.volumeRef,
          runner_token_hash: hashToken(token),
          updated_at: sql<Date>`now()`,
        })
        .where('id', '=', sandboxId)
        .where('status', '=', 'provisioning')
        .executeTakeFirst();
      if (updated.numUpdatedRows === 0n) {
        // Stopped while we were creating it.
        await this.provider.remove(sandboxId, { removeVolume: false });
        return;
      }
      await this.provider.start(sandboxId);
      await this.db
        .updateTable('sandboxes')
        .set({ status: 'starting', started_at: sql<Date>`now()`, updated_at: sql<Date>`now()` })
        .where('id', '=', sandboxId)
        .where('status', '=', 'provisioning')
        .execute();
      await this.notifySessions(sandboxId);
      this.logger.info('sandbox started', { sandboxId, providerRef: handle.providerRef });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn('sandbox provisioning failed', {
        sandboxId,
        attempt: job.retryCount,
        message,
      });
      if (job.retryCount < 3 && !/no such image/i.test(message)) throw error;
      await this.fail(sandboxId, 'provision_failed', message);
    }
  }

  /**
   * Marks a sandbox failed and ends its sessions with `session.failed`.
   *
   * @remarks
   * The decision is re-checked under the row lock, on the current row: a
   * runner timeout only applies to a sandbox that is still `starting` and
   * still past its deadline (a hello may have won the race while the monitor
   * awaited Docker), a provisioning failure only to one still provisioning or
   * starting. The container is removed only when this call made the
   * transition, so a healthy sandbox is never torn down by a stale decision.
   *
   * @param sandboxId - Sandbox.
   * @param reason - Failure reason recorded in the events.
   * @param message - Human-readable detail.
   * @returns True when the sandbox was failed by this call.
   */
  async fail(
    sandboxId: string,
    reason: 'provision_failed' | 'runner_timeout',
    message: string,
  ): Promise<boolean> {
    const outcome = await this.db.transaction().execute(async (tx) => {
      const sandbox = await this.lock(tx, sandboxId);
      const applies =
        sandbox !== undefined &&
        (reason === 'runner_timeout'
          ? sandbox.status === 'starting' && this.connectTimedOut(sandbox)
          : sandbox.status === 'provisioning' || sandbox.status === 'starting');
      if (!applies) return { won: false, ended: [] as string[] };
      await tx
        .updateTable('sandboxes')
        .set({
          status: 'failed',
          status_reason: message,
          runner_connected: false,
          ...this.endedNow(),
        })
        .where('id', '=', sandboxId)
        .execute();
      const ended = await this.endSessions(tx, sandboxId, (sessionId) =>
        this.eventLog.appendServerEvent(tx, sessionId, {
          type: 'session.failed',
          payload: { reason, message },
        }),
      );
      return { won: true, ended };
    });
    if (!outcome.won) {
      this.logger.info('sandbox failure skipped: its state changed', { sandboxId, reason });
      return false;
    }
    outcome.ended.forEach((sessionId) => {
      this.eventLog.notifyAppended(sessionId);
    });
    await this.provider.remove(sandboxId, { removeVolume: false }).catch((error: unknown) => {
      this.logger.warn('cleanup after failure failed', { sandboxId, error: String(error) });
    });
    return true;
  }

  /**
   * Job handler: waits (bounded) for the runner to detach the session, then
   * removes the container, keeps the volume and writes `session.stopped`.
   *
   * @param data - Job payload.
   */
  async stopForSession(data: JobPayloads['sandbox.stop']): Promise<void> {
    const { sandboxId, sessionId, reason } = data;
    const drained = await this.waitForDetach(sandboxId, sessionId);
    const others = await this.db
      .selectFrom('sessions')
      .select('id')
      .where('sandbox_id', '=', sandboxId)
      .where('id', '!=', sessionId)
      .where('status', 'not in', ['stopped', 'crashed', 'failed'])
      .execute();
    if (others.length === 0) {
      await this.db
        .updateTable('sandboxes')
        .set({ status: 'stopping', updated_at: sql<Date>`now()` })
        .where('id', '=', sandboxId)
        .where('status', 'in', ['provisioning', 'starting', 'running'])
        .execute();
      await this.provider.stop(sandboxId, 5);
      await this.provider.remove(sandboxId, { removeVolume: false });
    }
    await this.db.transaction().execute(async (tx) => {
      if (!drained) {
        await this.recordPossibleLoss(
          tx,
          sessionId,
          'forced_stop',
          'The session was stopped before the runner confirmed it had sent everything; events may be missing.',
        );
      }
      await this.eventLog.appendServerEvent(tx, sessionId, {
        type: 'session.stopped',
        payload: { reason },
      });
      await this.commands.cancelPendingForSession(tx, sessionId);
      if (others.length === 0) {
        await tx
          .updateTable('sandboxes')
          .set({ status: 'stopped', runner_connected: false, ...this.endedNow() })
          .where('id', '=', sandboxId)
          .where('status', '=', 'stopping')
          .execute();
      }
    });
    this.eventLog.notifyAppended(sessionId);
    this.logger.info('session stopped', { sessionId, sandboxId });
  }

  /**
   * One pass of the crash monitor: inspects every live sandbox and records
   * crashes and runner connection timeouts.
   *
   * @remarks
   * Polling (rather than the Docker events stream) keeps the server stateless
   * and survives restarts: a crash that happened while the server was down is
   * found on the first pass. Public for tests.
   */
  async monitorTick(): Promise<void> {
    if (this.monitorRunning) return;
    this.monitorRunning = true;
    try {
      const live = await this.db
        .selectFrom('sandboxes')
        .selectAll()
        .where('status', 'in', LIVE_STATUSES)
        .execute();
      for (const sandbox of live) {
        let state: SandboxState;
        try {
          state = await this.provider.inspect(sandbox.id);
        } catch (error) {
          this.logger.warn('inspect failed', { sandboxId: sandbox.id, error: String(error) });
          continue;
        }
        if (state.status === 'exited' || state.status === 'missing') {
          await this.recordCrash(sandbox.id, state);
        } else if (sandbox.status === 'starting' && this.connectTimedOut(sandbox)) {
          await this.fail(sandbox.id, 'runner_timeout', 'The runner did not connect in time');
        }
      }
    } catch (error) {
      this.logger.error('monitor pass failed', { error: String(error) });
    } finally {
      this.monitorRunning = false;
    }
  }

  /**
   * Finds the sandbox a runner token belongs to.
   *
   * @param token - Bearer token presented by the runner.
   * @returns The sandbox row, or undefined when the token is unknown or the sandbox ended.
   */
  async authenticateRunner(token: string): Promise<SandboxRow | undefined> {
    return this.db
      .selectFrom('sandboxes')
      .selectAll()
      .where('runner_token_hash', '=', hashToken(token))
      .where('status', 'in', RUNNER_STATUSES)
      .executeTakeFirst();
  }

  /**
   * Records that a sandbox's runner connected (and completed its hello).
   *
   * @param sandboxId - Sandbox.
   */
  async runnerConnected(sandboxId: string): Promise<void> {
    await this.db
      .updateTable('sandboxes')
      .set({
        runner_connected: true,
        runner_last_seen_at: sql<Date>`now()`,
        updated_at: sql<Date>`now()`,
        status: sql<SandboxStatus>`case when status in ('provisioning', 'starting') then 'running' else status end`,
      })
      .where('id', '=', sandboxId)
      .execute();
    await this.notifySessions(sandboxId);
  }

  /**
   * Records that a connected runner is alive (pong or message).
   *
   * @param sandboxId - Sandbox.
   */
  async runnerSeen(sandboxId: string): Promise<void> {
    await this.db
      .updateTable('sandboxes')
      .set({ runner_last_seen_at: sql<Date>`now()` })
      .where('id', '=', sandboxId)
      .execute();
  }

  /**
   * Records that a sandbox's runner disconnected.
   *
   * @param sandboxId - Sandbox.
   */
  async runnerDisconnected(sandboxId: string): Promise<void> {
    await this.db
      .updateTable('sandboxes')
      .set({ runner_connected: false, updated_at: sql<Date>`now()` })
      .where('id', '=', sandboxId)
      .execute();
    await this.notifySessions(sandboxId);
  }

  /**
   * Reads a sandbox row.
   *
   * @param sandboxId - Sandbox.
   * @returns The row, or undefined.
   */
  find(sandboxId: string): Promise<SandboxRow | undefined> {
    return this.db
      .selectFrom('sandboxes')
      .selectAll()
      .where('id', '=', sandboxId)
      .executeTakeFirst();
  }

  private async recordCrash(sandboxId: string, state: SandboxState): Promise<void> {
    const reason = state.oomKilled
      ? 'oom_killed'
      : state.status === 'missing'
        ? 'container_missing'
        : 'container_exited';
    const message =
      reason === 'oom_killed'
        ? 'The sandbox was killed because it ran out of memory'
        : reason === 'container_missing'
          ? 'The sandbox container disappeared'
          : `The sandbox container exited with code ${String(state.exitCode)}${state.error ? `: ${state.error}` : ''}`;
    const ended = await this.db.transaction().execute(async (tx) => {
      const sandbox = await this.lock(tx, sandboxId);
      if (sandbox === undefined || !(LIVE_STATUSES as readonly string[]).includes(sandbox.status)) {
        return [];
      }
      await tx
        .updateTable('sandboxes')
        .set({
          status: 'crashed',
          status_reason: message,
          exit_code: state.exitCode,
          oom_killed: state.oomKilled,
          runner_connected: false,
          ...this.endedNow(),
        })
        .where('id', '=', sandboxId)
        .execute();
      return this.endSessions(tx, sandboxId, async (sessionId) => {
        // The runner may have held events the server never received.
        await this.recordPossibleLoss(
          tx,
          sessionId,
          'crash',
          'The sandbox crashed; events it had not sent yet are lost.',
        );
        return this.eventLog.appendServerEvent(tx, sessionId, {
          type: 'session.crashed',
          payload: { reason, exitCode: state.exitCode, oomKilled: state.oomKilled, message },
        });
      });
    });
    ended.forEach((sessionId) => {
      this.eventLog.notifyAppended(sessionId);
    });
    if (ended.length > 0)
      this.logger.warn('sandbox crashed', { sandboxId, reason, exitCode: state.exitCode });
  }

  private async endSessions(
    tx: Tx,
    sandboxId: string,
    append: (sessionId: string) => Promise<SessionEvent | null>,
  ): Promise<string[]> {
    const sessions = await tx
      .selectFrom('sessions')
      .select(['id', 'status'])
      .where('sandbox_id', '=', sandboxId)
      .execute();
    const ended: string[] = [];
    for (const session of sessions) {
      if (isTerminalSessionStatus(session.status)) continue;
      await append(session.id);
      await this.commands.cancelPendingForSession(tx, session.id);
      ended.push(session.id);
    }
    return ended;
  }

  private async waitForDetach(sandboxId: string, sessionId: string): Promise<boolean> {
    const deadline = Date.now() + this.config.sandbox.stopTimeoutSeconds * 1000;
    while (Date.now() < deadline) {
      const detached = await this.db
        .selectFrom('session_events')
        .select('seq')
        .where('session_id', '=', sessionId)
        .where('type', '=', 'session.detached')
        .executeTakeFirst();
      if (detached !== undefined) return true;
      const sandbox = await this.find(sandboxId);
      if (sandbox === undefined || !sandbox.runner_connected) {
        // Nobody to wait for (never connected, or gone): give a reconnecting runner a moment.
        if (sandbox?.status !== 'running') return false;
      }
      await sleep(250);
    }
    this.logger.warn('runner did not detach in time; stopping anyway', { sandboxId, sessionId });
    return false;
  }

  /**
   * Credentials for the drivers used by the sandbox's sessions. Only the
   * credential a driver needs is passed, and only at container creation.
   *
   * @param sandboxId - Sandbox being provisioned.
   * @returns Environment variables to add to the container.
   */
  private async agentEnv(sandboxId: string): Promise<Record<string, string>> {
    const sessions = await this.db
      .selectFrom('sessions')
      .select('driver')
      .where('sandbox_id', '=', sandboxId)
      .execute();
    const env: Record<string, string> = {};
    const token = this.config.agentCredentials.claudeCodeOauthToken;
    if (token !== null && sessions.some((session) => session.driver === 'claude-code')) {
      env.CLAUDE_CODE_OAUTH_TOKEN = token;
    }
    return env;
  }

  /**
   * Records that a session's history may be incomplete (F03), just before its
   * terminal event. Nothing is recovered: the marker makes the possible loss
   * visible instead of silent.
   *
   * @param tx - Open transaction.
   * @param sessionId - Session.
   * @param reason - Why events may be missing.
   * @param message - Human-readable explanation.
   */
  private async recordPossibleLoss(
    tx: Tx,
    sessionId: string,
    reason: 'forced_stop' | 'crash',
    message: string,
  ): Promise<void> {
    // Locked first: a concurrent ingest cannot move last_seq past the value
    // the marker reports.
    const row = await tx
      .selectFrom('sessions')
      .select('last_seq')
      .where('id', '=', sessionId)
      .forUpdate()
      .executeTakeFirst();
    if (row === undefined || !(await this.runnerMayHoldEvents(tx, sessionId, row.last_seq))) {
      return;
    }
    await this.eventLog.appendServerEvent(tx, sessionId, {
      type: 'session.history_incomplete',
      payload: { reason, lastStoredSeq: row.last_seq, message },
    });
  }

  /**
   * Tells whether a runner may hold events of a session that the server
   * never received.
   *
   * @remarks
   * No when the runner's last event, `session.detached`, is stored (events
   * are stored in seq order, so nothing before it is missing). No when no
   * runner ever acknowledged the attach and no runner event is stored: no
   * runner held the session. (A runner that crashed right after sending its
   * ack, before the ack and any event arrived, is not covered.)
   *
   * @param tx - Open transaction.
   * @param sessionId - Session.
   * @param lastSeq - Its highest stored seq.
   * @returns True when events may be missing.
   */
  private async runnerMayHoldEvents(tx: Tx, sessionId: string, lastSeq: number): Promise<boolean> {
    const detached = await tx
      .selectFrom('session_events')
      .select('seq')
      .where('session_id', '=', sessionId)
      .where('type', '=', 'session.detached')
      .executeTakeFirst();
    if (detached !== undefined) return false;
    const runnerEvents = await tx
      .selectFrom('session_events')
      .select('seq')
      .where('session_id', '=', sessionId)
      .where('seq', '<=', lastSeq)
      .where('type', 'not in', [...SERVER_EVENT_TYPES])
      .limit(1)
      .executeTakeFirst();
    if (runnerEvents !== undefined) return true;
    const attachAcked = await tx
      .selectFrom('runner_commands')
      .select('id')
      .where('session_id', '=', sessionId)
      .where('kind', '=', 'session.attach')
      .where('status', '=', 'acked')
      .executeTakeFirst();
    return attachAcked !== undefined;
  }

  private connectTimedOut(sandbox: SandboxRow): boolean {
    const started = sandbox.started_at?.getTime() ?? sandbox.created_at.getTime();
    return Date.now() - started > this.config.sandbox.runnerConnectTimeoutSeconds * 1000;
  }

  private lock(tx: Tx, sandboxId: string): Promise<SandboxRow | undefined> {
    return tx
      .selectFrom('sandboxes')
      .selectAll()
      .where('id', '=', sandboxId)
      .forUpdate()
      .executeTakeFirst();
  }

  private endedNow(): {
    ended_at: ReturnType<typeof sql<Date>>;
    updated_at: ReturnType<typeof sql<Date>>;
  } {
    return { ended_at: sql<Date>`now()`, updated_at: sql<Date>`now()` };
  }

  private async notifySessions(sandboxId: string): Promise<void> {
    const sessions = await this.db
      .selectFrom('sessions')
      .select('id')
      .where('sandbox_id', '=', sandboxId)
      .execute();
    for (const session of sessions) this.bus.publish('session.changed', { sessionId: session.id });
  }
}
