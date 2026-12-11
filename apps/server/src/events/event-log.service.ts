import { Inject, Injectable } from '@nestjs/common';
import {
  type EventBody,
  isServerEventType,
  isTerminalSessionStatus,
  nextSessionStatus,
  parseSessionEvent,
  type SessionEvent,
  type SessionStatus,
} from '@app/protocol';
import { sql } from 'kysely';
import { BLOB_STORE, type BlobStore } from '../blob/blob-store.js';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import type { SessionRow } from '../db/schema.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';

/** Result of ingesting a batch of runner events. */
export interface IngestResult {
  /** Every event with `seq <= upToSeq` is stored: the value to ack. */
  upToSeq: number;
  /** Set when the server no longer accepts events for this session (terminal or unknown). */
  closedReason: string | null;
  /** True when the batch skipped a seq: the runner must resynchronise. */
  gap: boolean;
  /** Set when the batch breaks the protocol (nothing was stored): close the connection. */
  rejected: string | null;
}

/**
 * The session event log: append-only, ordered by `seq`, idempotent on
 * `(session_id, seq)`.
 *
 * @remarks
 * Every append locks the session row, applies the status projection
 * ({@link nextSessionStatus}) and advances `sessions.last_seq` in the same
 * transaction, so the log, the status and the high-water mark never disagree.
 */
@Injectable()
export class EventLogService {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(BLOB_STORE) private readonly blobs: BlobStore,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('event-log');
  }

  /**
   * Appends a server-written event inside the caller's transaction.
   *
   * @remarks
   * Only valid while no runner owns the session (before attach, or to end
   * it); see DECISIONS.md. The caller publishes {@link notifyAppended} after
   * its transaction commits.
   *
   * @param tx - Open transaction.
   * @param sessionId - Session to append to.
   * @param body - Event type and payload.
   * @returns The stored event, or null when the session is already terminal.
   * @throws Error when the session does not exist or the type is not server-written.
   */
  async appendServerEvent(
    tx: Tx,
    sessionId: string,
    body: EventBody,
  ): Promise<SessionEvent | null> {
    if (!isServerEventType(body.type)) {
      throw new Error(`Event type ${body.type} is not written by the server`);
    }
    const session = await this.lockSession(tx, sessionId);
    if (session === undefined) throw new Error(`Session ${sessionId} not found`);
    if (isTerminalSessionStatus(session.status)) return null;
    const event = parseSessionEvent({
      seq: session.last_seq + 1,
      type: body.type,
      payload: body.payload,
      ts: new Date().toISOString(),
    });
    await this.insert(tx, sessionId, event);
    await this.advance(tx, session, event.seq, nextSessionStatus(session.status, event.type));
    return event;
  }

  /**
   * Stores a batch of events sent by a runner, idempotently.
   *
   * @param sandboxId - Sandbox of the sending runner (authenticated).
   * @param sessionId - Session the events belong to.
   * @param events - Validated events, in seq order.
   * @returns What to ack and whether the session is closed for this runner.
   */
  async ingestRunnerEvents(
    sandboxId: string,
    sessionId: string,
    events: SessionEvent[],
  ): Promise<IngestResult> {
    // Blob references are created by the server only: a runner-supplied key
    // could point at another session's blob.
    if (events.some((event) => event.type === 'tool.result' && event.payload.blobKey !== null)) {
      return {
        upToSeq: 0,
        closedReason: null,
        gap: false,
        rejected: 'Runners may not supply blob references',
      };
    }
    const result = await this.db.transaction().execute(async (tx) => {
      const session = await this.lockSession(tx, sessionId);
      if (session?.sandbox_id !== sandboxId) {
        return { upToSeq: 0, closedReason: 'unknown session', gap: false, changed: false };
      }
      if (isTerminalSessionStatus(session.status)) {
        return {
          upToSeq: session.last_seq,
          closedReason: `session is ${session.status}`,
          gap: false,
          changed: false,
        };
      }
      let lastSeq = session.last_seq;
      let status = session.status;
      let gap = false;
      for (const event of events) {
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
        // Offloaded only now: the sandbox owns the session, the session is
        // live and this seq is new, so no rejected or duplicate event can
        // replace the bytes of a committed one.
        // Known secret values never enter the history (F07).
        const clean = { ...event, payload: secrets.redactDeep(event.payload) } as SessionEvent;
        await this.insert(tx, sessionId, await this.offloadLargePayloads(sessionId, clean));
        lastSeq = event.seq;
        status = nextSessionStatus(status, event.type);
      }
      const changed = lastSeq !== session.last_seq;
      if (changed) await this.advance(tx, session, lastSeq, status);
      return { upToSeq: lastSeq, closedReason: null, gap, changed };
    });
    if (result.changed) this.notifyAppended(sessionId);
    return {
      upToSeq: result.upToSeq,
      closedReason: result.closedReason,
      gap: result.gap,
      rejected: null,
    };
  }

  /**
   * Publishes the signals that tell readers (SSE streams) to re-read the session.
   *
   * @param sessionId - Session whose log or row changed.
   */
  notifyAppended(sessionId: string): void {
    this.bus.publish('session.events', { sessionId });
    this.bus.publish('session.changed', { sessionId });
  }

  /**
   * Reads events after a seq.
   *
   * @param sessionId - Session.
   * @param after - Exclusive lower bound (0 for the beginning).
   * @param limit - Maximum number of events.
   * @param db - Connection or transaction to read with.
   * @returns Events in seq order.
   */
  async listEvents(
    sessionId: string,
    after: number,
    limit: number,
    db: DbOrTx = this.db,
  ): Promise<SessionEvent[]> {
    const rows = await db
      .selectFrom('session_events')
      .select(['seq', 'type', 'payload', 'created_at'])
      .where('session_id', '=', sessionId)
      .where('seq', '>', after)
      .orderBy('seq')
      .limit(limit)
      .execute();
    return rows.map(
      (row) =>
        ({
          seq: row.seq,
          type: row.type,
          payload: row.payload,
          ts: row.created_at.toISOString(),
        }) as SessionEvent,
    );
  }

  /**
   * Reads one event.
   *
   * @param sessionId - Session.
   * @param seq - Sequence number.
   * @returns The event, or null.
   */
  async getEvent(sessionId: string, seq: number): Promise<SessionEvent | null> {
    const [event] = await this.listEvents(sessionId, seq - 1, 1);
    return event?.seq === seq ? event : null;
  }

  private lockSession(tx: Tx, sessionId: string): Promise<SessionRow | undefined> {
    return tx
      .selectFrom('sessions')
      .selectAll()
      .where('id', '=', sessionId)
      .forUpdate()
      .executeTakeFirst();
  }

  private async insert(tx: Tx, sessionId: string, event: SessionEvent): Promise<void> {
    await tx
      .insertInto('session_events')
      .values({
        session_id: sessionId,
        seq: event.seq,
        type: event.type,
        payload: JSON.stringify(event.payload),
        created_at: event.ts,
      })
      .onConflict((oc) => oc.columns(['session_id', 'seq']).doNothing())
      .execute();
  }

  private async advance(
    tx: Tx,
    session: SessionRow,
    lastSeq: number,
    status: SessionStatus,
  ): Promise<void> {
    await tx
      .updateTable('sessions')
      .set({
        last_seq: lastSeq,
        status,
        updated_at: sql<Date>`now()`,
        ended_at: isTerminalSessionStatus(status) ? sql<Date>`now()` : session.ended_at,
      })
      .where('id', '=', session.id)
      .execute();
  }

  /**
   * Moves a large tool output to the blob store and keeps a truncated copy
   * inline. Called only for an event being inserted for the first time, so
   * the blob of a committed event is never rewritten.
   *
   * @param sessionId - Session of the event.
   * @param event - Event to inspect.
   * @returns The event, possibly with a truncated output and a blob key.
   */
  private async offloadLargePayloads(
    sessionId: string,
    event: SessionEvent,
  ): Promise<SessionEvent> {
    if (event.type !== 'tool.result') return event;
    const limit = this.config.blob.toolOutputInlineBytes;
    const bytes = Buffer.from(event.payload.output, 'utf8');
    if (bytes.length <= limit) return event;
    const blobKey = `sessions/${sessionId}/events/${event.seq.toString()}/output.txt`;
    await this.blobs.put(blobKey, bytes);
    const inline = new TextDecoder('utf-8', { fatal: false })
      .decode(bytes.subarray(0, limit))
      .replace(/�$/, '');
    return { ...event, payload: { ...event.payload, output: inline, truncated: true, blobKey } };
  }
}
