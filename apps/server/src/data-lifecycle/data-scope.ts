import { sql } from 'kysely';
import type { AuthorizationAction, Me } from '@app/protocol';
import type { DbOrTx, Tx } from '../db/database.js';
import { organizationActor, requireAction } from '../organizations/organization-access.js';

/** Null for personal data, an organization id for organization data. */
export type DataScope = string | null;

/**
 * Serializes lifecycle changes with other servers handling lifecycle work.
 * @param tx - Transaction holding the lock until commit.
 */
export async function lockLifecycle(tx: Tx): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtext('orch.data_lifecycle'))`.execute(tx);
}

/**
 * Checks the caller's current organization authorization. For mutations, hold
 * the organization lock so a role change cannot race the operation.
 * @param db - Connection or transaction.
 * @param user - Authenticated account.
 * @param scope - Target organization or personal scope.
 * @param action - Authorization required in an organization.
 */
export async function authorizeData(
  db: DbOrTx,
  user: Me,
  scope: DataScope,
  action: AuthorizationAction,
): Promise<void> {
  if (scope === null) return;
  if (db.isTransaction) {
    await db
      .selectFrom('organizations')
      .select('id')
      .where('id', '=', scope)
      .forNoKeyUpdate()
      .executeTakeFirst();
  }
  requireAction(await organizationActor(db, scope, user), action);
}
