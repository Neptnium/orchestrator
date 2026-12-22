import {
  SANDBOX_TOKEN_REVOCATIONS,
  type SandboxTokenRevocations,
} from '../source-control/sandbox-token-revocations.js';
import { createHash } from 'node:crypto';
import { insertWorkerReport } from '../worker-reports/worker-report-store.js';
import { Inject, Injectable } from '@nestjs/common';
import {
  EventPayloadSchemas,
  type EventBody,
  type EventsPage,
  isServerEventType,
  isTerminalEventType,
  isTerminalSessionStatus,
  nextSessionActivity,
  normalizeAgentOptions,
  nextSessionStatus,
  parseSessionEvent,
  type SessionActivity,
  type SessionEvent,
  type SessionStatus,
  trackSessionPermissions,
  artifactBlobKey,
} from '@app/protocol';
import { sql } from 'kysely';
import { AuditService } from '../audit/audit.service.js';
import { redactArtifact } from '../artifacts/artifact-metadata.js';
import { AutomationEventsService } from '../automations/automation-events.service.js';
import { BLOB_STORE, BlobLimitError, type BlobStore } from '../blob/blob-store.js';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { readSessionHistoryBytes } from '../data-lifecycle/installation-data.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import type { SessionRow } from '../db/schema.js';
import { EnvironmentService } from '../environment/environment.service.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { ReviewProjection } from '../reviews/review-projection.js';
import { BlobCleanupService } from '../jobs/blob-cleanup.service.js';
import { JobsService } from '../jobs/jobs.service.js';
import { recordBudgetTurns } from '../budgets/budget-accounting.js';
import { projectUsageReports } from '../usage/usage-projection.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import {
  checkRunnerGrant,
  type RunnerGrant,
  type RunnerGrantRefusal,
} from '../sandboxes/runner-tokens.js';
import { CommandsService } from '../sessions/commands.service.js';
import {
  endHandoff,
  outstandingTransfers,
  projectHandoffEvent,
  expectedHandoff,
} from '../sessions/handoff-projection.js';
import { storeAccountCatalog } from '../agent-accounts/model-catalog.js';
import { openSessionPermissions } from './pending-permissions.js';

const HISTORY_BUDGET_EXCEEDED = 'Session history byte budget exceeded.';

/** Result of ingesting a batch of runner events. */
export interface IngestResult {
  /** Every event with `seq <= upToSeq` is stored: the value to ack. */
  upToSeq: number;
  /** Events of the batch this call stored (resent duplicates and refused ones excluded). */
  stored: number;
  /** Set when the server no longer accepts events for this session (terminal or unknown). */
  closedReason: string | null;
  /** True when the batch skipped a seq: the runner must resynchronise. */
  gap: boolean;
  /** Reason for a protocol error. A closed session may have stored a valid prefix. */
  rejected: string | null;
  /** Seq where the batch differs from the stored event (nothing was stored), or null. */
  conflictSeq: number | null;
  /** True when the connection was superseded before writing (nothing was stored). */
  superseded: boolean;
  /**
   * Set when the writer's token no longer holds (nothing was stored): its
   * sandbox moved to another generation (`token_superseded`), ended or was
   * deleted (`unauthorized`).
   */
  refused: RunnerGrantRefusal | null;
}

/** What a session row projects from its history: status, activity and last activity. */
interface SessionProjection {
  status: SessionStatus;
  activity: SessionActivity;
  /** `ts` of the last event applied. */
  lastActivityAt: string;
}

interface StoredEvent {
  seq: number;
  type: string;
  payload: unknown;
  created_at: Date;
}

/**
 * The session event log: append-only, ordered by `seq`, idempotent on
 * `(session_id, seq)`.
 *
 * @remarks
 * Every append locks the session row, applies the status and activity
 * projections ({@link nextSessionStatus}, {@link nextSessionActivity}),
 * moves `last_activity_at` to the event's `ts` and advances the seq and byte
 * totals in the same transaction. The status reaching a terminal value
 * records the session's end for event automations in that transaction too.
 */
@Injectable()
export class EventLogService {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(BLOB_STORE) private readonly blobs: BlobStore,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(BlobCleanupService) private readonly blobCleanup: BlobCleanupService,
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(SANDBOX_TOKEN_REVOCATIONS) private readonly gitTokens: SandboxTokenRevocations,
    @Inject(LOGGER) logger: JsonLogger,
    @Inject(ReviewProjection) private readonly reviews: ReviewProjection,
    @Inject(CommandsService) private readonly commands: CommandsService,
    @Inject(AutomationEventsService) private readonly automationEvents: AutomationEventsService,
    @Inject(EnvironmentService) private readonly environment: EnvironmentService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {
    this.logger = logger.child('event-log');
  }

  /**
   * Records an action the agent's own judgement refused in Auto
   * (`action.refused`): an audit event with the refused tool call, and a
   * warning in the server log without its command text.
   *
   * @param tx - The ingest transaction, after the event was appended.
   * @param sessionId - The session.
   * @param sandboxId - Its sandbox, whose runner wrote the event.
   * @param event - The refusal.
   */
  private async recordRefusal(
    tx: Tx,
    sessionId: string,
    sandboxId: string,
    event: Extract<SessionEvent, { type: 'action.refused' }>,
  ): Promise<void> {
    const { turnId, toolCallId, reason } = event.payload;
    const call =
      toolCallId === null
        ? undefined
        : await tx
            .selectFrom('session_events')
            .select('payload')
            .where('session_id', '=', sessionId)
            .where('type', '=', 'tool.call')
            .where(sql<string>`payload->>'toolCallId'`, '=', toolCallId)
            .orderBy('seq', 'desc')
            .limit(1)
            .executeTakeFirst();
    const tool = EventPayloadSchemas['tool.call'].safeParse(call?.payload);
    await this.audit.recordIn(tx, {
      action: 'session.action_refused',
      actor: { kind: 'runner', sandboxId, sessionId },
      target: { kind: 'session', id: sessionId },
      outcome: 'denied',
      metadata: {
        turnId,
        toolCallId,
        tool: tool.success ? tool.data.name : undefined,
        kind: tool.success ? tool.data.kind : undefined,
        title: tool.success ? tool.data.title : undefined,
        reason,
      },
    });
    this.logger.warn('agent action refused in auto', { sessionId, turnId, toolCallId });
  }

  /**
   * Appends a server-written event inside the caller's transaction.
   *
   * @remarks
   * Only valid when no runner owns the sequence: before attach, during
   * fenced recovery or at session end. The caller publishes
   * {@link notifyAppended} after its transaction commits.
   *
   * @param tx - Open transaction.
   * @param sessionId - Session to append to.
   * @param body - Event type and payload.
   * @returns The stored event, or null when the session is terminal and the event is not a restart.
   * @throws Error when the session does not exist or the type is not server-written.
   */
  async appendServerEvent(
    tx: Tx,
    sessionId: string,
    body: EventBody,
  ): Promise<SessionEvent | null> {
    if (!isServerEventType(body.type) && body.type !== 'session.transferred') {
      throw new Error(`Event type ${body.type} is not written by the server`);
    }
    let session = await this.lockSession(tx, sessionId);
    if (session === undefined) throw new Error(`Session ${sessionId} not found`);
    if (
      isTerminalSessionStatus(session.status) &&
      body.type !== 'session.restarted' &&
      body.type !== 'session.continued_in'
    )
      return null;
    if (isTerminalEventType(body.type)) {
      for (const transfer of await outstandingTransfers(tx, sessionId)) {
        await this.appendServerEvent(tx, sessionId, transfer);
      }
      const continuation = await tx
        .selectFrom('session_continuations')
        .select('successor_id')
        .where('source_id', '=', sessionId)
        .where('status', '=', 'continued')
        .executeTakeFirst();
      if (continuation?.successor_id != null) {
        await this.appendServerEvent(tx, sessionId, {
          type: 'session.continued_in',
          payload: { sessionId: continuation.successor_id },
        });
      }
      session = (await this.lockSession(tx, sessionId)) ?? session;
    }
    const event = parseSessionEvent({
      seq: session.last_seq + 1,
      type: body.type,
      payload: body.payload,
      ts: new Date().toISOString(),
    });
    const bytes = await this.insert(tx, sessionId, event);
    if (bytes === null) throw new Error('Unconditional session event insert returned no row');
    if (isTerminalEventType(event.type)) {
      await tx
        .updateTable('session_handoff_requests')
        .set({ closed_at: sql<Date>`now()` })
        .where('session_id', '=', sessionId)
        .where('ready_at', 'is', null)
        .where('closed_at', 'is', null)
        .execute();
    }
    await this.reviews.apply(tx, session, event);
    const status = nextSessionStatus(session.status, event.type);
    const projection = {
      status,
      activity: nextSessionActivity(session.activity, status, event),
      lastActivityAt: event.ts,
    };
    await this.advance(
      tx,
      session,
      event.seq,
      BigInt(session.history_bytes) + BigInt(bytes),
      projection,
    );
    await this.notifications.projectSessionEvent(tx, session, event, projection);
    if (isTerminalEventType(event.type)) await endHandoff(tx, sessionId);
    return event;
  }

  /**
   * Stores a batch of events sent by a runner, idempotently.
   *
   * @remarks
   * A batch with a blob reference is refused whole (`rejected`, nothing
   * stored). An event over the history budget, or stamped more than
   * `runnerClockSkewSeconds` ahead of the server clock, fails the session
   * after the events before it (`rejected` and `closedReason`).
   *
   * @param sandboxId - Sandbox of the sending runner (authenticated).
   * @param sessionId - Session the events belong to.
   * @param events - Validated events, in seq order.
   * @param isCurrentWriter - Checked under the session lock before writing and again just
   *   before commit; a connection superseded by then writes nothing (its transaction rolls back).
   * @param grant - The grant of the sending connection's token, or null for
   *   a caller that is no connection (tests). Checked in Postgres before
   *   anything is written, with the tokens of its generation locked until
   *   commit (`checkRunnerGrant`): a batch of a token whose sandbox moved to
   *   another generation writes nothing (`refused`).
   * @returns What to ack and whether the session is closed for this runner.
   */
  async ingestRunnerEvents(
    sandboxId: string,
    sessionId: string,
    events: SessionEvent[],
    isCurrentWriter: () => boolean = () => true,
    grant: Pick<RunnerGrant, 'sandboxId' | 'generation' | 'connectionId'> | null = null,
  ): Promise<IngestResult> {
    // The server alone sets output blob keys. Artifact references are verified
    // against their upload under the session lock below.
    if (
      events.some(
        (event) =>
          (event.type === 'tool.result' || event.type === 'script.finished') &&
          event.payload.blobKey !== null,
      )
    ) {
      return {
        upToSeq: 0,
        stored: 0,
        closedReason: null,
        gap: false,
        rejected: 'Runners may not supply blob references',
        conflictSeq: null,
        superseded: false,
        refused: null,
      };
    }
    // SEC-09: a runner's `ts` becomes the stored event time, `last_activity_at`
    // and the order of usage readings. An event stamped beyond the allowed
    // skew fails the session, as the history budget does: clamping would
    // store a `ts` an identical resend no longer matches, and a refusal that
    // only closed the connection would be resent at every reconnection.
    const skewSeconds = this.config.runnerClockSkewSeconds;
    const latest = Date.now() + skewSeconds * 1000;
    const nothing = {
      stored: 0,
      gap: false,
      changed: false,
      reviewWorkerId: null as string | null,
      conflictSeq: null,
      superseded: false,
      refused: null as RunnerGrantRefusal | null,
      notificationOwner: null as string | null,
      rejected: null as string | null,
      stopRequested: false,
    };
    const superseded = { ...nothing, upToSeq: 0, closedReason: null, superseded: true };
    await this.environment.registerSandboxValues(sandboxId);
    const clean = events.map(
      (event) =>
        ({
          ...event,
          payload: secrets.redactEventPayload(event.type, event.payload),
        }) as SessionEvent,
    );
    const needsBlobs = clean.some(
      (event) =>
        hasOutput(event) &&
        Buffer.byteLength(event.payload.output) > this.config.blob.toolOutputInlineBytes,
    );
    const write = (prefix: string | null) =>
      this.db.transaction().execute(async (tx) => {
        // A submission waits for its worker (another sandbox) before it takes
        // its own token lock: the end of this sandbox, which needs that token
        // lock and not the worker, never waits for a busy worker.
        if (clean.some((event) => event.type === 'review.submitted')) {
          await this.reviews.lockSubmissionWorker(tx, sessionId, sandboxId);
        }
        // Then before anything is written or any session of this sandbox is
        // locked, as lifecycle code locks the tokens before sessions. Held
        // until commit: the end of the sandbox waits for this batch.
        if (grant !== null) {
          const refused = await checkRunnerGrant(tx, grant, true);
          if (refused !== null) return { ...nothing, upToSeq: 0, closedReason: null, refused };
        }
        if (prefix !== null) await this.blobCleanup.keepOnCommit(tx, prefix);
        // Only a session of the sender's sandbox is locked: another sandbox's
        // row is neither locked nor waited for, under this sandbox's token lock.
        const session = await this.lockSession(tx, sessionId, sandboxId);
        // Checked under the lock: a connection replaced while this batch waited
        // must not write (F10).
        if (!isCurrentWriter()) return superseded;
        if (session?.sandbox_id !== sandboxId) {
          return { ...nothing, upToSeq: 0, closedReason: 'unknown session' };
        }
        if (isTerminalSessionStatus(session.status)) {
          return {
            ...nothing,
            upToSeq: session.last_seq,
            closedReason: `session is ${session.status}`,
          };
        }
        for (const event of clean) {
          if (event.type !== 'artifact.created' || event.seq <= session.last_seq) continue;
          const ref = redactArtifact(event.payload.artifact);
          const artifact = await tx
            .selectFrom('artifacts')
            .select(['id', 'name', 'size', 'sha256', 'media_type as mediaType', 'deleted_at'])
            .where('id', '=', ref.id)
            .where('session_id', '=', sessionId)
            .forShare()
            .executeTakeFirst();
          const expected = artifact === undefined ? undefined : redactArtifact(artifact);
          if (
            artifact === undefined ||
            expected === undefined ||
            ref.size !== expected.size ||
            ref.sha256 !== expected.sha256 ||
            ref.name !== expected.name ||
            ref.mediaType !== expected.mediaType ||
            (artifact.deleted_at === null && !(await this.hasArtifactBlob(sessionId, ref.id)))
          ) {
            return {
              ...nothing,
              upToSeq: session.last_seq,
              closedReason: null,
              rejected: 'Invalid artifact reference',
            };
          }
        }
        const conflictSeq = await this.findConflict(tx, sessionId, session.last_seq, clean);
        if (conflictSeq !== null) {
          return { ...nothing, upToSeq: session.last_seq, closedReason: null, conflictSeq };
        }
        let lastSeq = session.last_seq;
        const historyLimit = BigInt(await readSessionHistoryBytes(tx, this.config));
        let historyBytes = BigInt(session.history_bytes);
        let projection: SessionProjection | null = null;
        const usageEvents: Extract<SessionEvent, { type: 'usage.updated' }>[] = [];
        const completedTurns: Extract<SessionEvent, { type: 'turn.completed' }>[] = [];
        let gap = false;
        let notificationOwner: string | null = null;
        let reviewWorkerId: string | null = null;
        let rejected: string | null = null;
        let stopRequested = false;
        // Only a batch with a permission resolution needs the prefix's open requests.
        // Requests alone move the status to waiting regardless of the previous set.
        // With the seq that opened each request, for the notification projection.
        const open = clean.some(
          (event) => event.seq > lastSeq && event.type === 'permission.resolved',
        )
          ? await openSessionPermissions(tx, sessionId, lastSeq)
          : new Map<string, number>();
        const pending = new Set(open.keys());
        let stopReason: 'history_budget' | 'clock_skew' = 'history_budget';
        for (const event of clean) {
          if (event.seq <= lastSeq) continue;
          if (event.seq !== lastSeq + 1) {
            gap = true;
            break;
          }
          if (isServerEventType(event.type)) {
            this.logger.warn('runner sent a server-only event type; ignored', {
              sessionId,
              type: event.type,
              seq: event.seq,
            });
            gap = true;
            break;
          }
          if (Date.parse(event.ts) > latest) {
            rejected = `Event ${String(event.seq)} is stamped more than ${String(skewSeconds)} s ahead of the server clock.`;
            stopReason = 'clock_skew';
            break;
          }
          if (event.type === 'session.transferred') {
            const [transfer] = await outstandingTransfers(tx, sessionId, event.payload.commandId);
            if (
              transfer === undefined ||
              !deepEqual(secrets.redactEventPayload(event.type, transfer.payload), event.payload)
            ) {
              rejected = 'Invalid transfer event';
              break;
            }
          }
          if (
            event.type === 'session.handoff' &&
            !(await expectedHandoff(tx, sessionId, event.payload))
          ) {
            rejected = 'Invalid handoff event';
            break;
          }
          if (event.type === 'worker.report' && session.role !== 'worker') {
            rejected = 'Only workers can file reports';
            break;
          }
          // Offloaded only now: the sandbox owns the session, the session is
          // live and this seq is new, so no rejected or duplicate event can
          // replace the bytes of a committed one.
          const stored = await this.offloadLargePayloads(prefix, event);
          const bytes = await this.insert(
            tx,
            sessionId,
            stored.event,
            stored.discardedOutputDigest,
            historyLimit - historyBytes,
          );
          if (bytes === null) {
            if (
              prefix !== null &&
              hasOutput(stored.event) &&
              stored.event.payload.blobKey !== null
            ) {
              await this.blobCleanup.enqueue(tx, `${prefix}/${event.seq.toString()}`);
            }
            rejected = HISTORY_BUDGET_EXCEEDED;
            break;
          }
          historyBytes += BigInt(bytes);
          if (stored.event.type === 'worker.report') {
            await insertWorkerReport(tx, session, stored.event);
          }
          if (event.type === 'usage.updated') usageEvents.push(event);
          if (stored.event.type === 'turn.completed') completedTurns.push(stored.event);
          await projectHandoffEvent(tx, this.jobs, this.commands, sessionId, stored.event);
          const accountId =
            session.agent_account_selected_by === session.owner_id
              ? session.agent_account_id
              : null;
          if (event.type === 'turn.completed' && accountId !== null) {
            await tx
              .insertInto('agent_account_turn_usage')
              .values({
                session_id: sessionId,
                seq: event.seq,
                account_id: accountId,
                user_id: session.owner_id,
                input_tokens: event.payload.usage?.inputTokens ?? null,
                output_tokens: event.payload.usage?.outputTokens ?? null,
              })
              .execute();
          }
          const review = await this.reviews.apply(tx, session, stored.event);
          reviewWorkerId = review?.workerId ?? reviewWorkerId;
          notificationOwner = review?.notificationOwner ?? notificationOwner;
          if (event.type === 'session.configured') {
            const { model, effort, approvalMode, agentOptions } = event.payload;
            await tx
              .updateTable('sessions')
              .set({
                model,
                effort,
                approval_mode: approvalMode,
                // The whole configuration: absent (a runner without options) is none.
                agent_options: JSON.stringify(normalizeAgentOptions(agentOptions)),
              })
              .where('id', '=', sessionId)
              .execute();
          } else if (
            event.type === 'agent.models' &&
            event.payload.driver === session.driver &&
            event.payload.models.length > 0
          ) {
            const models = JSON.stringify(event.payload.models);
            if (accountId === null) {
              await tx
                .insertInto('driver_model_catalogs')
                .values({ user_id: session.owner_id, driver: session.driver, models })
                .onConflict((conflict) =>
                  conflict.columns(['user_id', 'driver']).doUpdateSet({ models }),
                )
                .execute();
            } else {
              await storeAccountCatalog(tx, accountId, event.payload.models, false);
            }
          } else if (event.type === 'branch.created' || event.type === 'branch.pushed') {
            await this.recordBranch(tx, session, event);
          } else if (event.type === 'pull_request.requested') {
            // With the event, or not at all: the job reads the request from
            // the stored event, and answers it once (see `PullRequestsService`).
            await this.jobs.send(
              'pull_request.open',
              { sessionId, seq: event.seq },
              { db: tx, singletonKey: `${sessionId}:${event.seq.toString()}` },
            );
          } else if (event.type === 'action.refused') {
            await this.recordRefusal(tx, session.id, sandboxId, event);
            if (await this.notifications.raiseActionBlocked(tx, session, event)) {
              notificationOwner = session.owner_id;
            }
          } else if (event.type === 'agent.error' && event.payload.fatal) {
            if (await this.commands.requestStop(tx, sandboxId, sessionId, 'driver_failed')) {
              stopRequested = true;
              if (await this.notifications.clearSessionPermissions(tx, sessionId)) {
                notificationOwner = session.owner_id;
              }
            }
          }
          lastSeq = event.seq;
          const previous: SessionProjection = projection ?? {
            status: session.status,
            activity: session.activity,
            lastActivityAt: event.ts,
          };
          trackSessionPermissions(pending, event);
          if (event.type === 'permission.requested') {
            open.set(JSON.stringify([event.payload.turnId, event.payload.requestId]), event.seq);
          }
          for (const key of open.keys()) if (!pending.has(key)) open.delete(key);
          const status = nextSessionStatus(previous.status, event.type, pending.size > 0);
          projection = {
            status,
            activity: nextSessionActivity(previous.activity, status, event),
            lastActivityAt: event.ts,
          };
          if (await this.notifications.projectSessionEvent(tx, session, event, projection, open)) {
            notificationOwner = session.owner_id;
          }
        }
        if (projection !== null) {
          await projectUsageReports(
            tx,
            session,
            usageEvents,
            this.config.usage.maxAccountsPerDriver,
          );
          await recordBudgetTurns(tx, session, completedTurns);
          await this.advance(tx, session, lastSeq, historyBytes, projection);
        }
        if (rejected !== null) {
          // Leave room for one server-owned termination marker even when the
          // runner spent the entire allowance. It occupies the rejected seq.
          await this.appendServerEvent(tx, sessionId, {
            type: 'session.failed',
            payload: { reason: 'protocol_error', message: rejected },
          });
          await this.commands.cancelPendingForSession(tx, sessionId);
          await this.jobs.send(
            'sandbox.stop',
            { sandboxId, sessionId, reason: stopReason },
            {
              db: tx,
              singletonKey: `${stopReason === 'history_budget' ? 'history-budget' : 'clock-skew'}:${sessionId}`,
            },
          );
          notificationOwner = session.owner_id;
        }
        const changed = projection !== null || rejected !== null;
        if (changed) {
          // Checked again just before commit: a connection replaced while this
          // batch was being written (a blob, the rows) rolls it back. A
          // replacement registered during the commit itself waits for it
          // before reading its watermarks (`RunnerGateway`, hello).
          if (!isCurrentWriter()) throw new SupersededWrite();
        }
        return {
          ...nothing,
          upToSeq: lastSeq,
          stored: lastSeq - session.last_seq,
          closedReason: rejected,
          rejected,
          gap,
          changed,
          notificationOwner,
          reviewWorkerId,
          stopRequested,
        };
      });
    const writing = needsBlobs ? this.blobCleanup.stage(sessionId, write) : write(null);
    const result = await writing.catch((error: unknown) => {
      if (error instanceof SupersededWrite) return superseded;
      throw error;
    });
    if (result.changed) this.notifyAppended(sessionId, result.notificationOwner);
    if (result.stopRequested) this.commands.notify(sandboxId);
    if (result.reviewWorkerId !== null) {
      this.bus.publish('session.reviews', { sessionId: result.reviewWorkerId });
      this.bus.publish('session.reviews', { sessionId });
    }
    return {
      upToSeq: result.upToSeq,
      stored: result.stored,
      closedReason: result.closedReason,
      gap: result.gap,
      rejected: result.rejected,
      conflictSeq: result.conflictSeq,
      superseded: result.superseded,
      refused: result.refused,
    };
  }

  private async hasArtifactBlob(sessionId: string, artifactId: string): Promise<boolean> {
    const blob = await this.blobs.open(artifactBlobKey(sessionId, artifactId));
    if (blob === null) return false;
    blob.destroy();
    return true;
  }

  /**
   * Publishes the signals that tell readers (SSE streams) to re-read the session.
   *
   * @param sessionId - Session whose log or row changed.
   * @param notificationOwner - Known affected owner, null for no change, or absent to look up the owner.
   */
  notifyAppended(sessionId: string, notificationOwner?: string | null): void {
    this.bus.publish('session.events', { sessionId });
    this.bus.publish('session.changed', { sessionId });
    if (notificationOwner === undefined) void this.notifications.signalSession(sessionId);
    else if (notificationOwner !== null) this.notifications.signal(notificationOwner);
  }

  /**
   * Reads a contiguous byte- and count-bounded page after a seq.
   *
   * @param sessionId - Session.
   * @param after - Exclusive lower bound (0 for the beginning).
   * @param limit - Maximum number of events.
   * @param db - Connection or transaction to read with.
   * @returns The page and its continuation cursor. A first event too large for
   *   the page is represented by a small error event at the same sequence.
   */
  async listEvents(
    sessionId: string,
    after: number,
    limit: number,
    db: DbOrTx = this.db,
  ): Promise<EventsPage> {
    const maxBytes = this.config.history.maxPageBytes;
    // Rank sizes only, with one extra row to establish whether replay should
    // continue. The oversized head never sends its original payload to pg.
    const { rows } = await sql<StoredEvent & { omitted: boolean; has_more: boolean }>`
      with candidates as (
        select seq, event_bytes from session_events
        where session_id = ${sessionId} and seq > ${after}
        order by seq limit ${limit + 1}
      ), ranked as (
        select seq, event_bytes,
          sum(event_bytes) over (order by seq rows unbounded preceding) as page_bytes,
          row_number() over (order by seq) as position,
          count(*) over () as candidate_count
        from candidates
      )
      select event.seq, event.type, event.created_at,
        case when ranked.event_bytes <= ${maxBytes} then event.payload end as payload,
        ranked.event_bytes > ${maxBytes} as omitted,
        ranked.position < ranked.candidate_count as has_more
      from ranked join session_events event on event.session_id = ${sessionId} and event.seq = ranked.seq
      where ranked.position <= ${limit} and (ranked.page_bytes <= ${maxBytes} or ranked.position = 1)
      order by event.seq
    `.execute(db);
    const last = rows.at(-1);
    return {
      events: rows.map((row) =>
        row.omitted
          ? {
              seq: row.seq,
              ts: row.created_at.toISOString(),
              type: 'agent.error',
              payload: {
                turnId: null,
                code: 'history_event_too_large',
                message:
                  'A stored event was omitted because it exceeds the history page byte limit.',
                fatal: false,
              },
            }
          : toSessionEvent(row),
      ),
      nextAfter: last?.seq ?? after,
      hasMore: last?.has_more ?? false,
    };
  }

  /**
   * Reads one event.
   *
   * @param sessionId - Session.
   * @param seq - Sequence number.
   * @returns The event, or null.
   */
  async getEvent(sessionId: string, seq: number): Promise<SessionEvent | null> {
    const row = await this.db
      .selectFrom('session_events')
      .select(['seq', 'type', 'payload', 'created_at'])
      .where('session_id', '=', sessionId)
      .where('seq', '=', seq)
      .executeTakeFirst();
    return row === undefined ? null : toSessionEvent(row);
  }

  /**
   * Compares the events of a batch that are already stored (seq at or below
   * `lastSeq`) with the stored rows. An identical resend is a harmless
   * duplicate; a different event at the same seq means two writers (or a
   * runner that lost its state) and is reported, never skipped (F10).
   *
   * @param tx - Open transaction.
   * @param sessionId - Session.
   * @param lastSeq - Highest stored seq.
   * @param events - The batch.
   * @returns The first conflicting seq, or null.
   */
  private async findConflict(
    tx: Tx,
    sessionId: string,
    lastSeq: number,
    events: SessionEvent[],
  ): Promise<number | null> {
    const seen = events.filter((event) => event.seq <= lastSeq);
    if (seen.length === 0) return null;
    const rows = await tx
      .selectFrom('session_events')
      .select(['seq', 'type', 'payload', 'created_at', 'discarded_output_digest'])
      .where('session_id', '=', sessionId)
      .where(
        'seq',
        'in',
        seen.map((event) => event.seq),
      )
      .execute();
    const stored = new Map(rows.map((row) => [row.seq, row]));
    for (const event of seen) {
      const row = stored.get(event.seq);
      if (
        row === undefined ||
        !(await this.sameStoredEvent(row, event.type, event.ts, event.payload))
      )
        return event.seq;
    }
    return null;
  }

  /**
   * Tells whether a stored row is the same event as an incoming one: same type,
   * same timestamp and same payload. A tool or script output moved to the blob store is
   * compared byte for byte with the blob: the inline copy is only a prefix.
   * When a quota prevented offloading, a private digest checks the discarded bytes.
   *
   * @param row - Stored event and optional output digest.
   * @param type - Incoming type.
   * @param ts - Incoming timestamp.
   * @param payload - Incoming payload, redacted like stored payloads.
   * @returns True for an identical resend; false when it differs or its blob is missing.
   */
  private async sameStoredEvent(
    row: {
      type: string;
      payload: unknown;
      created_at: Date;
      discarded_output_digest: string | null;
    },
    type: string,
    ts: string,
    payload: unknown,
  ): Promise<boolean> {
    if (row.type !== type || row.created_at.getTime() !== Date.parse(ts)) return false;
    const kept = row.payload as Record<string, unknown>;
    const sent = payload as Record<string, unknown>;
    const blobKey = kept.blobKey;
    const digest = row.discarded_output_digest;
    if (
      (OUTPUT_EVENT_TYPES as readonly string[]).includes(type) &&
      kept.truncated === true &&
      (typeof blobKey === 'string' || digest !== null)
    ) {
      const { output: _o1, truncated: _t1, blobKey: _b1, ...keptRest } = kept;
      const { output: sentOutput, truncated: sentTruncated, blobKey: _b2, ...sentRest } = sent;
      if (typeof sentOutput !== 'string' || !deepEqual(keptRest, sentRest)) return false;
      const expected = Buffer.from(sentOutput, 'utf8');
      if (digest !== null) return digest === outputDigest(expected, sentTruncated === true);
      if (typeof blobKey !== 'string') return false;
      const stream = await this.blobs.open(blobKey);
      if (stream === null) return false;
      let offset = 0;
      for await (const data of stream) {
        const chunk = data as Buffer;
        if (!chunk.equals(expected.subarray(offset, offset + chunk.length))) return false;
        offset += chunk.length;
      }
      return offset === expected.length;
    }
    return deepEqual(kept, sent);
  }

  /**
   * Records what a runner reported about its session's branch, in the
   * transaction that stores the event.
   *
   * @remarks
   * Bookkeeping, not truth: a sandbox writes these events. The row says
   * when the branch was checked out and what was last pushed, which is when
   * the git host is worth asking. Only the branch the server assigned to
   * the session is recorded; a report about another one stays an event and
   * nothing more.
   *
   * @param tx - The ingest transaction.
   * @param session - The locked session row.
   * @param event - The stored (redacted) event.
   */
  private async recordBranch(
    tx: Tx,
    session: SessionRow,
    event: Extract<SessionEvent, { type: 'branch.created' | 'branch.pushed' }>,
  ): Promise<void> {
    if (session.branch === null || event.payload.branch !== session.branch) {
      this.logger.warn('runner reported a branch that is not the session branch; not recorded', {
        sessionId: session.id,
        type: event.type,
        seq: event.seq,
      });
      return;
    }
    const row = { session_id: session.id, branch: session.branch };
    if (event.type === 'branch.created') {
      const created = {
        base_branch: event.payload.baseBranch,
        base_commit: event.payload.baseCommit,
        created_at: event.ts,
      };
      await tx
        .insertInto('session_branches')
        .values({ ...row, ...created, head_commit: null, pushed_at: null })
        .onConflict((conflict) => conflict.column('session_id').doUpdateSet(created))
        .execute();
      return;
    }
    const pushed = { head_commit: event.payload.headCommit, pushed_at: event.ts };
    await tx
      .insertInto('session_branches')
      .values({
        ...row,
        ...pushed,
        base_branch: null,
        base_commit: null,
        created_at: null,
        push_count: 1,
      })
      .onConflict((conflict) =>
        conflict.column('session_id').doUpdateSet({
          ...pushed,
          push_count: sql<number>`session_branches.push_count + 1`,
        }),
      )
      .execute();
  }

  private lockSession(
    tx: Tx,
    sessionId: string,
    sandboxId?: string,
  ): Promise<SessionRow | undefined> {
    let query = tx.selectFrom('sessions').selectAll().where('id', '=', sessionId);
    if (sandboxId !== undefined) query = query.where('sandbox_id', '=', sandboxId);
    return query.forUpdate().executeTakeFirst();
  }

  private async insert(
    tx: Tx,
    sessionId: string,
    event: SessionEvent,
    discardedOutputDigest: string | null = null,
    byteAllowance: bigint | null = null,
  ): Promise<number | null> {
    // Use the same byte measurement as the generated column and check it
    // before inserting. All writers hold the session row lock.
    const fits =
      byteAllowance === null
        ? sql`true`
        : sql`session_event_bytes(candidate.payload) <= ${byteAllowance.toString()}::bigint`;
    const { rows } = await sql<{ event_bytes: number }>`
      insert into session_events (session_id, seq, type, payload, discarded_output_digest, created_at)
      select ${sessionId}, ${event.seq}, ${event.type}, candidate.payload, ${discardedOutputDigest}, ${event.ts}
      from (select ${JSON.stringify(event.payload)}::jsonb as payload) candidate
      where ${fits}
      on conflict (session_id, seq) do nothing
      returning event_bytes
    `.execute(tx);
    return rows[0]?.event_bytes ?? null;
  }

  private async advance(
    tx: Tx,
    session: SessionRow,
    lastSeq: number,
    historyBytes: bigint,
    projection: SessionProjection,
  ): Promise<void> {
    const { status } = projection;
    await tx
      .updateTable('sessions')
      .set({
        last_seq: lastSeq,
        history_bytes: historyBytes.toString(),
        status,
        activity: projection.activity,
        last_activity_at: projection.lastActivityAt,
        updated_at: sql<Date>`now()`,
        ended_at: isTerminalSessionStatus(status)
          ? isTerminalSessionStatus(session.status)
            ? session.ended_at
            : sql<Date>`now()`
          : session.ended_at,
      })
      .where('id', '=', session.id)
      .execute();
    if (!isTerminalSessionStatus(session.status) && isTerminalSessionStatus(status)) {
      await this.gitTokens.revokeOutstanding(tx, { sessionId: session.id });
      await this.automationEvents.recordSessionEnd(tx, session, status);
    }
  }

  /**
   * Moves a large tool or script output to the blob store and keeps a
   * truncated copy inline. Called only for an event being inserted for the
   * first time, so the blob of a committed event is never rewritten.
   *
   * @param prefix - Blob namespace of this ingest attempt, if one is needed.
   * @param event - Event to inspect.
   * @returns The event with its inline preview and, if its full output was discarded, its digest.
   */
  private async offloadLargePayloads(
    prefix: string | null,
    event: SessionEvent,
  ): Promise<{ event: SessionEvent; discardedOutputDigest?: string }> {
    if (!hasOutput(event) || prefix === null) return { event };
    const limit = this.config.blob.toolOutputInlineBytes;
    const bytes = Buffer.from(event.payload.output, 'utf8');
    if (bytes.length <= limit) return { event };
    const blobKey = `${prefix}/${event.seq.toString()}/output.txt`;
    // Keep a leading BOM and skip an incomplete code point at the byte limit.
    const inline = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes.subarray(0, limit), {
      stream: true,
    });
    try {
      await this.blobs.put(blobKey, bytes);
      return { event: withPreview(event, inline, blobKey) };
    } catch (error) {
      if (!(error instanceof BlobLimitError)) throw error;
      this.logger.warn('keeping tool output preview after blob quota breach', {
        prefix,
        seq: event.seq,
        reason: error.message,
      });
      return {
        event: withPreview(event, inline, null),
        discardedOutputDigest: outputDigest(bytes, event.payload.truncated),
      };
    }
  }
}

function toSessionEvent(row: StoredEvent): SessionEvent {
  return {
    seq: row.seq,
    type: row.type,
    payload: row.payload,
    ts: row.created_at.toISOString(),
  } as SessionEvent;
}

/**
 * Identifies the full redacted output and its original truncation flag for resends.
 * @param bytes - UTF-8 bytes before taking the inline preview.
 * @param truncated - Truncation flag supplied by the runner.
 * @returns Hex SHA-256 digest.
 */
function outputDigest(bytes: Buffer, truncated: boolean): string {
  return createHash('sha256')
    .update(truncated ? '1' : '0')
    .update(bytes)
    .digest('hex');
}

/**
 * Event types whose `output` the server moves to the blob store when it is
 * long (`blobKey`, set by the server only): tool results and script runs.
 */
const OUTPUT_EVENT_TYPES = ['tool.result', 'script.finished'] as const;

/** An event with an `output` the server may move to the blob store. */
type OutputEvent = Extract<SessionEvent, { type: (typeof OUTPUT_EVENT_TYPES)[number] }>;

/**
 * Tells whether an event carries an output the blob store may hold.
 *
 * @param event - An event.
 * @returns True for a `tool.result` or a `script.finished`.
 */
function hasOutput(event: SessionEvent): event is OutputEvent {
  return (OUTPUT_EVENT_TYPES as readonly string[]).includes(event.type);
}

/**
 * Replaces the output of an event with its inline preview.
 *
 * @param event - A tool result or script run.
 * @param preview - The start of the output kept inline.
 * @param blobKey - Blob holding the whole output, or null when it was discarded.
 * @returns The event, marked truncated.
 */
function withPreview(event: OutputEvent, preview: string, blobKey: string | null): SessionEvent {
  // The spread keeps the event's own type: only the three output fields change.
  return {
    ...event,
    payload: { ...event.payload, output: preview, truncated: true, blobKey },
  } as SessionEvent;
}

/** Thrown inside an ingest transaction to roll it back when its connection was superseded. */
class SupersededWrite extends Error {}

/**
 * Structural equality of JSON values, ignoring key order (Postgres `jsonb`
 * does not keep it).
 *
 * @param a - First value.
 * @param b - Second value.
 * @returns True when equal.
 */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((key) =>
    deepEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
  );
}
