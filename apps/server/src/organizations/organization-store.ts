import { randomUUID } from 'node:crypto';
import { DEFAULT_ORGANIZATION_NAME, DEFAULT_ORGANIZATION_SLUG, type Me } from '@app/protocol';
import { sql } from 'kysely';
import { ForbiddenException } from '@nestjs/common';
import type { DbOrTx, Tx } from '../db/database.js';
import type { ProvisionedSsoUser, SsoUserProvisioning } from '../sso/sso-user-provisioning.js';

/** Enrolls newly provisioned single sign-on accounts in the default organization. */
export class DefaultOrganizationSsoProvisioning implements SsoUserProvisioning {
  /**
   * Gives the new account a member role and selects its organization in the sign-in transaction.
   * @param tx - Transaction that created the account and its identity link.
   * @param user - Newly provisioned account.
   * @remarks If there is no default organization, the account starts without a membership.
   */
  async userCreated(tx: Tx, user: ProvisionedSsoUser): Promise<void> {
    const organization = await tx
      .selectFrom('organizations')
      .select('id')
      .where('is_default', '=', true)
      .forKeyShare()
      .executeTakeFirst();
    if (organization === undefined) return;
    await tx
      .insertInto('organization_members')
      .values({ organization_id: organization.id, user_id: user.id, role: 'member' })
      .execute();
    await tx
      .updateTable('users')
      .set({ current_organization_id: organization.id })
      .where('id', '=', user.id)
      .execute();
  }
}

/**
 * Serializes first-account creation across setup and environment seeding.
 *
 * @param tx - Transaction creating the first account.
 */
export async function lockUsers(tx: Tx): Promise<void> {
  await sql`lock table users in share row exclusive mode`.execute(tx);
}

/**
 * Creates an organization and its first owner in the caller's transaction.
 *
 * @param tx - Transaction that created the organization.
 * @param organizationId - New organization.
 * @param userId - Its first owner.
 */
export async function addOwner(tx: Tx, organizationId: string, userId: string): Promise<void> {
  const account = await tx
    .selectFrom('users')
    .select('id')
    .where('id', '=', userId)
    .where('disabled_at', 'is', null)
    .forUpdate()
    .executeTakeFirst();
  if (!account) throw new ForbiddenException('Account is disabled');
  await tx
    .insertInto('organization_members')
    .values({ organization_id: organizationId, user_id: userId, role: 'owner' })
    .execute();
  await tx
    .updateTable('users')
    .set({ current_organization_id: organizationId })
    .where('id', '=', userId)
    .where('current_organization_id', 'is', null)
    .execute();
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
    .insertInto('users')
    .values({ id, email, password_hash: passwordHash, instance_admin: true })
    .execute();
  const organizationId = randomUUID();
  await tx
    .insertInto('organizations')
    .values({
      id: organizationId,
      name: DEFAULT_ORGANIZATION_NAME,
      slug: DEFAULT_ORGANIZATION_SLUG,
      is_default: true,
    })
    .execute();
  await addOwner(tx, organizationId, id);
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
    .leftJoin('organization_members as membership', (join) =>
      join
        .onRef('membership.user_id', '=', 'users.id')
        .onRef('membership.organization_id', '=', 'users.current_organization_id'),
    )
    .leftJoin('organizations as organization', 'organization.id', 'membership.organization_id')
    .where('users.disabled_at', 'is', null)
    .select([
      'users.id',
      'users.email',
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
  const { id, email, admin, organizationId, name, slug, role } = row;
  return {
    id,
    email,
    admin,
    currentOrganization:
      organizationId !== null && name !== null && slug !== null && role !== null
        ? { id: organizationId, name, slug, role }
        : null,
  };
}
