import { RunnerCommandSchema } from '@app/protocol';
import type { Selectable } from 'kysely';
import type { Tx } from '../../db/database.js';
import type { SessionHandoffRequestsTable } from '../../db/schema.js';
import type { CommandsService } from '../commands.service.js';

/**
 * Places unconfirmed transitions after the recovery attach in the outbox.
 * @param tx - Recovery transaction holding the session lock.
 * @param commands - Runner outbox.
 * @param sandboxId - Sandbox retaining the session workspace.
 * @param handoff - Open durable invitation and command references.
 */
export async function recoverHandoffCommands(
  tx: Tx,
  commands: CommandsService,
  sandboxId: string,
  handoff: Selectable<SessionHandoffRequestsTable>,
): Promise<void> {
  const toReissue = {
    pause_command_id: handoff.paused_at === null ? handoff.pause_command_id : null,
    resolution_command_id: handoff.resolution_command_id,
  };
  for (const field of ['pause_command_id', 'resolution_command_id'] as const) {
    const commandId = toReissue[field];
    if (commandId === null) continue;
    const row = await tx
      .selectFrom('runner_commands')
      .select('command')
      .where('id', '=', commandId)
      .executeTakeFirstOrThrow();
    const parsed = RunnerCommandSchema.parse(row.command);
    if (parsed.kind !== 'session.handoff') throw new Error('Stored handoff command is invalid');
    const { commandId: _old, ...body } = parsed;
    const queued = await commands.enqueue(tx, sandboxId, body);
    await tx
      .updateTable('session_handoff_requests')
      .set({ [field]: queued.commandId })
      .where('id', '=', handoff.id)
      .execute();
  }
}
