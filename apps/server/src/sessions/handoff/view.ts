import { HandoffRequestSchema } from '@app/protocol';
import type { Selectable } from 'kysely';
import { secrets } from '../../common/secrets.js';
import type { DbOrTx } from '../../db/database.js';
import type { SessionHandoffRequestsTable } from '../../db/schema.js';

/** Time a recipient has to answer a handoff. */
export const HANDOFF_LIFETIME_MS = 24 * 60 * 60 * 1_000;

/**
 * Resolves the people recorded on an invitation or a transition.
 * @param db - Connection or transaction.
 * @param row - Invitation identities and note.
 * @param actorId - Person who triggered this transition.
 * @returns Redacted timeline fields.
 */
export async function handoffPeople(
  db: DbOrTx,
  row: Pick<SessionHandoffRequestsTable, 'id' | 'from_user_id' | 'to_user_id' | 'note'>,
  actorId: string,
) {
  const users = await db
    .selectFrom('users')
    .select(['id', 'email'])
    .where('id', 'in', [row.from_user_id, row.to_user_id, actorId])
    .execute();
  const email = (userId: string) =>
    secrets.redact(users.find(({ id }) => id === userId)?.email ?? '');
  return {
    handoffId: row.id,
    actorId,
    actorEmail: email(actorId),
    fromUserId: row.from_user_id,
    fromEmail: email(row.from_user_id),
    toUserId: row.to_user_id,
    toEmail: email(row.to_user_id),
    note: row.note,
  };
}

/**
 * Maps an invitation and its runner barrier to the client contract.
 * @param db - Connection or transaction.
 * @param row - Durable request.
 * @param driver - Session's current agent driver.
 * @param usesServerCredentials - Whether the current model uses an operator credential.
 * @returns Wire view of the invitation.
 */
export async function handoffView(
  db: DbOrTx,
  row: Selectable<SessionHandoffRequestsTable>,
  driver: string,
  usesServerCredentials = false,
) {
  const commandId = row.resolution_command_id ?? row.pause_command_id;
  const command = await db
    .selectFrom('runner_commands')
    .select('error')
    .where('id', '=', commandId)
    .executeTakeFirst();
  return HandoffRequestSchema.parse({
    ...(await handoffPeople(db, row, row.requested_by)),
    state: row.state,
    driver,
    usesServerCredentials,
    expiresAt: row.expires_at.toISOString(),
    paused: row.paused_at !== null,
    ready: row.ready_at !== null,
    error: command?.error ?? null,
  });
}
