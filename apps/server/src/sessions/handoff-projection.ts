import {
  RunnerCommandSchema,
  MAX_PROMPT_LENGTH,
  SessionTransferredPayloadSchema,
  type EventBody,
  type SessionEvent,
} from '@app/protocol';
import { sql } from 'kysely';
import { isDeepStrictEqual } from 'node:util';
import { secrets } from '../common/secrets.js';
import type { Tx } from '../db/database.js';
import type { JobsService } from '../jobs/jobs.service.js';
import type { CommandsService } from './commands.service.js';

type Transfer = Extract<EventBody, { type: 'session.transferred' }>;

/**
 * Verifies that a runner's transition confirms the current invitation and its command.
 * @param tx - Session event transaction.
 * @param sessionId - Session that owns the invitation.
 * @param payload - Runner's sequenced confirmation.
 * @returns Whether this is the expected confirmation.
 */
export async function expectedHandoff(
  tx: Tx,
  sessionId: string,
  payload: Extract<SessionEvent, { type: 'session.handoff' }>['payload'],
): Promise<boolean> {
  const row = await tx
    .selectFrom('session_handoff_requests')
    .select(['pause_command_id', 'resolution_command_id', 'paused_at', 'ready_at', 'state'])
    .where('session_id', '=', sessionId)
    .where('id', '=', payload.handoffId)
    .executeTakeFirst();
  if (row === undefined || row.ready_at !== null) return false;
  const commandId =
    payload.action === 'requested' ? row.pause_command_id : row.resolution_command_id;
  if (
    commandId !== payload.commandId ||
    (payload.action === 'requested'
      ? row.paused_at !== null
      : row.paused_at === null || row.state !== payload.action)
  )
    return false;
  const stored = await tx
    .selectFrom('runner_commands')
    .select('command')
    .where('id', '=', commandId)
    .where('session_id', '=', sessionId)
    .executeTakeFirst();
  const parsed = RunnerCommandSchema.safeParse(stored?.command);
  return (
    parsed.success &&
    parsed.data.kind === 'session.handoff' &&
    isDeepStrictEqual(
      secrets.redactEventPayload('session.handoff', {
        ...parsed.data.transition,
        commandId,
      }),
      payload,
    )
  );
}

/**
 * Reads transfers committed by the API but not yet recorded in the timeline.
 * The caller holds the session lock, so the runner and a terminal writer cannot race.
 * @param tx - Session transaction.
 * @param sessionId - Session that changed owner.
 * @param commandId - Verify a particular runner event, or find all missing transfers before ending.
 * @returns Canonical transfer events from the command outbox.
 */
export async function outstandingTransfers(
  tx: Tx,
  sessionId: string,
  commandId?: string,
): Promise<Transfer[]> {
  let query = tx
    .selectFrom('runner_commands as cmd')
    .select(sql`command - array['kind', 'sessionId', 'conversationContext']`.as('payload'))
    .where('cmd.session_id', '=', sessionId)
    .where('cmd.kind', '=', 'session.transfer')
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom('session_events as ev')
            .select('ev.seq')
            .whereRef('ev.session_id', '=', 'cmd.session_id')
            .where('ev.type', '=', 'session.transferred')
            .where(sql<string>`ev.payload->>'commandId'`, '=', sql<string>`cmd.id::text`),
        ),
      ),
    );
  if (commandId !== undefined) query = query.where('cmd.id', '=', commandId);
  return (await query.orderBy('cmd.position').execute()).map(({ payload }) => ({
    type: 'session.transferred',
    payload: SessionTransferredPayloadSchema.parse(payload),
  }));
}

/**
 * Projects note turns and enqueues the readiness job from committed runner events.
 * @param tx - Transaction holding the event's session lock.
 * @param jobs - Transactional job queue.
 * @param commands - Runner outbox, including a queued detach.
 * @param sessionId - Session of the runner event.
 * @param event - New runner event.
 */
export async function projectHandoffEvent(
  tx: Tx,
  jobs: JobsService,
  commands: CommandsService,
  sessionId: string,
  event: SessionEvent,
): Promise<void> {
  if (event.type === 'session.ready') {
    const continuation = await tx
      .selectFrom('session_continuations')
      .select('id')
      .where('successor_id', '=', sessionId)
      .where('status', '=', 'starting')
      .where('ready_seq', 'is', null)
      .executeTakeFirst();
    if (continuation !== undefined && (await commands.findDetach(tx, sessionId)) === undefined) {
      await tx
        .updateTable('session_continuations')
        .set({ ready_seq: event.seq })
        .where('id', '=', continuation.id)
        .execute();
      await jobs.send(
        'session.continue',
        { successorId: sessionId },
        { db: tx, singletonKey: sessionId },
      );
    }
  } else if (event.type === 'session.handoff') {
    const { handoffId, action, fromUserId } = event.payload;
    await tx
      .updateTable('session_handoff_requests')
      .set(
        action === 'requested' ? { paused_at: sql<Date>`now()` } : { ready_at: sql<Date>`now()` },
      )
      .where('session_id', '=', sessionId)
      .where('id', '=', handoffId)
      .execute();
    if (action === 'requested') {
      await tx
        .updateTable('model_gateway_tokens')
        .set({ revoked_at: sql<Date>`now()` })
        .where('session_id', '=', sessionId)
        .where('revoked_at', 'is', null)
        .execute();
    }
    if (action === 'accepted') {
      await tx
        .deleteFrom('agent_account_deliveries')
        .where('session_id', '=', sessionId)
        .where('user_id', '=', fromUserId)
        .execute();
    }
  } else if (event.type === 'session.transferred') {
    // The runner closed the previous agent before reporting the transfer.
    await tx
      .deleteFrom('agent_account_deliveries')
      .where('session_id', '=', sessionId)
      .where('user_id', '=', event.payload.fromUserId)
      .execute();
  } else if (event.type === 'prompt.cancelled') {
    await tx
      .updateTable('session_continuations')
      .set({
        status: 'failed',
        error: 'The handoff note request was cancelled.',
      })
      .where('source_id', '=', sessionId)
      .where('status', '=', 'writing')
      .where('command_id', '=', event.payload.commandId)
      .execute();
  } else if (event.type === 'turn.completed') {
    const draft = await tx
      .selectFrom('session_continuations')
      .select(['command_id', 'start_seq'])
      .where('source_id', '=', sessionId)
      .where('status', '=', 'writing')
      .executeTakeFirst();
    if (draft === undefined) return;
    const turn = await tx
      .selectFrom('session_events')
      .select('seq')
      .where('session_id', '=', sessionId)
      .where('seq', '>', draft.start_seq)
      .where('seq', '<', event.seq)
      .where('type', '=', 'turn.started')
      .where(sql<string>`payload->>'turnId'`, '=', event.payload.turnId)
      .where(sql<string>`payload->>'commandId'`, '=', draft.command_id)
      .executeTakeFirst();
    if (turn === undefined) return;
    const successful =
      event.payload.stopReason === 'end_turn' || event.payload.stopReason === 'max_tokens';
    const note = successful ? await readNote(tx, sessionId, turn.seq, event) : '';
    await tx
      .updateTable('session_continuations')
      .set(
        note === ''
          ? {
              status: 'failed',
              error: 'The agent finished without a handoff note. Request a new note to try again.',
            }
          : { status: 'draft', note },
      )
      .where('source_id', '=', sessionId)
      .execute();
  }
}

async function readNote(
  tx: Tx,
  sessionId: string,
  startedAt: number,
  event: Extract<SessionEvent, { type: 'turn.completed' }>,
): Promise<string> {
  const { rows } = await sql<{ note: string | null }>`
    with answer as materialized (
      select seq, payload->>'messageId' as message_id, payload->>'text' as text
      from session_events
      where session_id = ${sessionId} and seq > ${startedAt} and seq < ${event.seq}
        and type = 'assistant.delta' and payload->>'turnId' = ${event.payload.turnId}
    )
    select string_agg(left(text, ${MAX_PROMPT_LENGTH} - before_chars::integer), '' order by seq) as note
    from (
      select seq, text,
        coalesce(sum(length(text)) over (order by seq rows between unbounded preceding and 1 preceding), 0) as before_chars
      from answer
      where message_id = (select message_id from answer order by seq desc limit 1)
    ) chunks where before_chars < ${MAX_PROMPT_LENGTH}
  `.execute(tx);
  return (rows[0]?.note ?? '').slice(0, MAX_PROMPT_LENGTH).trim();
}

/**
 * Fails an unfinished draft after its source stops or its successor fails before readiness.
 * @param tx - Transaction appending the terminal session event.
 * @param sessionId - Session that ended.
 */
export async function endHandoff(tx: Tx, sessionId: string): Promise<void> {
  await tx
    .updateTable('session_continuations')
    .set({
      status: 'failed',
      error: 'The source session ended before the note was ready.',
    })
    .where('source_id', '=', sessionId)
    .where('status', '=', 'writing')
    .execute();
  await tx
    .updateTable('session_continuations')
    .set({
      status: 'failed',
      error:
        'The new session failed before it was ready. Check its timeline and push the source branch before trying again.',
    })
    .where('successor_id', '=', sessionId)
    .where('status', '=', 'starting')
    .where('ready_seq', 'is', null)
    .execute();
}
