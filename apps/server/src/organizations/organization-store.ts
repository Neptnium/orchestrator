import { randomUUID } from 'node:crypto';
import { DEFAULT_ORGANIZATION_NAME, DEFAULT_ORGANIZATION_SLUG, type Me } from '@app/protocol';
import { sql } from 'kysely';
import { profileAvatarUrl } from '../auth/profile-avatar.js';
import type { DbOrTx, Tx } from '../db/database.js';

/**
 * Serializes first-account creation across setup and environment seeding.
 *
 * @param tx - Transaction creating the first account.
 */
export async function lockUsers(tx: Tx): Promise<void> {
  await sql`lock table users in share row exclusive mode`.execute(tx);
}

/**
 * Creates the first account and its default organization after locking the users table.
 *
 * @param tx - Transaction holding the users table lock.
 * @param id - New account id.
 * @param email - Normalized account email.
 * @param passwordHash - Scrypt hash for the new account.
 */
export async function createFirstAccount(
  tx: Tx,
  id: string,
  email: string,
  passwordHash: string,
): Promise<void> {
  await tx
    .insertInto('organizations')
    .values({
      id: randomUUID(),
      name: DEFAULT_ORGANIZATION_NAME,
      slug: DEFAULT_ORGANIZATION_SLUG,
    })
    .onConflict((conflict) => conflict.doNothing())
    .execute();
  await tx
    .insertInto('users')
    .values({ id, email, password_hash: passwordHash, instance_admin: true })
    .execute();
  await tx
    .updateTable('organization_members')
    .set({ role: 'owner' })
    .where('user_id', '=', id)
    .execute();
}

/**
 * Loads the account and its current membership, optionally through a valid login session.
 *
 * @param db - Database or transaction.
 * @param account - Account id or digest of a login session token.
 * @returns The account, or null if the selector did not match.
 */
export async function readMe(
  db: DbOrTx,
  account: { userId: string } | { tokenHash: string },
): Promise<Me | null> {
  let query = db
    .selectFrom('users')
    .innerJoin('organization_members as membership', 'membership.user_id', 'users.id')
    .innerJoin('organizations as organization', 'organization.id', 'membership.organization_id')
    .where('users.disabled_at', 'is', null)
    .select([
      'users.id',
      'users.email',
      'users.display_name',
      'users.avatar_version',
      'users.instance_admin as admin',
      'organization.id as organizationId',
      'organization.name',
      'organization.slug',
      'membership.role',
    ]);
  query =
    'userId' in account
      ? query.where('users.id', '=', account.userId)
      : query
          .innerJoin('auth_sessions', 'auth_sessions.user_id', 'users.id')
          .where('auth_sessions.token_hash', '=', account.tokenHash)
          .where('auth_sessions.expires_at', '>', sql<Date>`now()`);
  const row = await query.executeTakeFirst();
  if (row === undefined) return null;
  const { id, email, display_name, avatar_version, admin, organizationId, name, slug, role } = row;
  return {
    id,
    email,
    ...(display_name === null ? {} : { displayName: display_name }),
    ...(avatar_version === null ? {} : { avatarUrl: profileAvatarUrl(avatar_version) }),
    admin,
    currentOrganization: { id: organizationId, name, slug, role },
  };
}
