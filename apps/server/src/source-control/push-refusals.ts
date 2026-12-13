import { REPOSITORY_PUSH_REFUSAL_RETRY_MS } from '@app/protocol';
import { sql } from 'kysely';
import type { DbOrTx } from '../db/database.js';

/*
 * The provider's refusals of push credentials, per connection and
 * repository (docs/protocol.md, "Repository credentials", and
 * `isPushRefusalActive`): for an hour after a refusal that establishes the
 * repository cannot get write credentials through the connection, push
 * requests for it get read access without asking the provider again.
 */

/** Longest provider message kept with a refusal, in characters. */
const MAX_REFUSAL_MESSAGE_LENGTH = 500;

/**
 * Returns the stored name of a repository: `owner/name`, lowercase.
 *
 * @param repository - Owner and name.
 * @returns The key.
 */
export function pushRefusalRepository(repository: { owner: string; name: string }): string {
  return `${repository.owner}/${repository.name}`.toLowerCase();
}

/**
 * Records a refusal of push credentials for a repository.
 *
 * @param db - Connection or transaction.
 * @param input - The connection, the repository, the failure's kind and its
 *   message (already redacted).
 */
export async function recordPushRefusal(
  db: DbOrTx,
  input: {
    connectionId: string;
    repository: { owner: string; name: string };
    reason: string;
    message: string | null;
  },
): Promise<void> {
  const values = {
    connection_id: input.connectionId,
    repository: pushRefusalRepository(input.repository),
    refused_at: sql<Date>`now()`,
    reason: input.reason,
    message: input.message?.slice(0, MAX_REFUSAL_MESSAGE_LENGTH) ?? null,
  };
  await db
    .insertInto('source_control_push_refusals')
    .values(values)
    .onConflict((conflict) =>
      conflict.columns(['connection_id', 'repository']).doUpdateSet({
        refused_at: values.refused_at,
        reason: values.reason,
        message: values.message,
      }),
    )
    .execute();
}

/**
 * Tells whether a refusal of push credentials for a repository still holds.
 *
 * @param db - Connection or transaction.
 * @param connectionId - The connection.
 * @param repository - The repository.
 * @returns True within `REPOSITORY_PUSH_REFUSAL_RETRY_MS` of the last refusal,
 *   on the database's clock.
 */
export async function isPushRefused(
  db: DbOrTx,
  connectionId: string,
  repository: { owner: string; name: string },
): Promise<boolean> {
  const row = await db
    .selectFrom('source_control_push_refusals')
    .select('connection_id')
    .where('connection_id', '=', connectionId)
    .where('repository', '=', pushRefusalRepository(repository))
    .where(
      'refused_at',
      '>',
      sql<Date>`now() - make_interval(secs => ${REPOSITORY_PUSH_REFUSAL_RETRY_MS / 1000})`,
    )
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * Lists the repositories of a connection whose push refusal still holds.
 *
 * @param db - Connection or transaction.
 * @param connectionIds - The connections.
 * @returns `<connection id> <owner/name>` keys, lowercase repositories.
 */
export async function activePushRefusals(
  db: DbOrTx,
  connectionIds: readonly string[],
): Promise<Set<string>> {
  if (connectionIds.length === 0) return new Set();
  const rows = await db
    .selectFrom('source_control_push_refusals')
    .select(['connection_id', 'repository'])
    .where('connection_id', 'in', connectionIds)
    .where(
      'refused_at',
      '>',
      sql<Date>`now() - make_interval(secs => ${REPOSITORY_PUSH_REFUSAL_RETRY_MS / 1000})`,
    )
    .execute();
  return new Set(rows.map((row) => `${row.connection_id} ${row.repository}`));
}
