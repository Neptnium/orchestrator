import {
  automationRunOutcome,
  isTerminalSessionStatus,
  type AutomationRunOutcome,
  type SessionEvent,
} from '@app/protocol';
import type { Selectable } from 'kysely';
import type { Tx } from '../db/database.js';
import type { AutomationRunsTable } from '../db/schema.js';

/**
 * Projects the prompt's final outcome while the caller holds its run lock.
 * @param tx - Transaction holding the run lock.
 * @param run - The active run and its prompt command.
 * @param now - Time to assign when the run finishes.
 * @returns The run state after following the session.
 */
export async function followAutomationRun(
  tx: Tx,
  run: Selectable<AutomationRunsTable>,
  now: () => Date,
): Promise<AutomationRunOutcome['status']> {
  let outcome: AutomationRunOutcome;
  if (run.session_id === null || run.prompt_command_id === null) {
    outcome = { status: 'cancelled', reason: 'stopped' };
  } else {
    const rows = await tx
      .selectFrom('session_events')
      .selectAll()
      .where('session_id', '=', run.session_id)
      .where('type', 'in', [
        'user.message',
        'turn.started',
        'turn.completed',
        'prompt.cancelled',
        'session.detached',
        'session.stopped',
        'session.crashed',
        'session.failed',
      ])
      .orderBy('seq')
      .execute();
    const events = rows.map(
      (row) =>
        ({
          type: row.type,
          payload: row.payload,
          seq: row.seq,
          ts: row.created_at.toISOString(),
        }) as SessionEvent,
    );
    outcome = automationRunOutcome(events, run.prompt_command_id);
    if (outcome.status === 'running') {
      const session = await tx
        .selectFrom('sessions')
        .select('status')
        .where('id', '=', run.session_id)
        .executeTakeFirst();
      const command = await tx
        .selectFrom('runner_commands')
        .select('status')
        .where('id', '=', run.prompt_command_id)
        .executeTakeFirst();
      // An older runner may reject a prompt without emitting its turn events.
      // Terminal session status is covered by the event on the next pass.
      if (
        command?.status === 'rejected' &&
        session !== undefined &&
        !isTerminalSessionStatus(session.status)
      ) {
        outcome = { status: 'failed', reason: 'session_failed' };
      }
    }
  }
  if (outcome.status !== 'running') {
    await tx
      .updateTable('automation_runs')
      .set({
        status: outcome.status,
        reason: 'reason' in outcome ? outcome.reason : null,
        finished_at: now(),
      })
      .where('id', '=', run.id)
      .execute();
  }
  return outcome.status;
}
