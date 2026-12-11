import { PLACEHOLDER_ADMIN_PASSWORD } from '../config/config.js';
import type { Db } from '../db/database.js';
import { hashPassword } from './password.js';

/** Shortest accepted password, in characters (same rule as `ORCH_ADMIN_PASSWORD`). */
export const MIN_PASSWORD_LENGTH = 8;

/** Outcome of a password reset. */
export interface PasswordResetResult {
  /** Login sessions of the account that were revoked. */
  revokedSessions: number;
}

/**
 * Replaces a user's password and revokes every login session of that user.
 *
 * @remarks
 * The explicit way to change the seeded admin's password: `ORCH_ADMIN_PASSWORD`
 * only seeds the first boot and never overwrites a stored password. Revoking
 * sessions in the same transaction means a browser logged in with the old
 * password cannot keep acting after the reset. A login in progress is
 * serialized with it on the user row (`AuthService.login`), so it cannot
 * open a session that outlives the reset either. Shared by `AuthService` and
 * the `reset-admin-password` command.
 *
 * @param db - Database.
 * @param email - Account email (case-insensitive).
 * @param newPassword - New password.
 * @returns How many login sessions were revoked.
 * @throws Error when the password is too short or the placeholder, or the account does not exist.
 */
export async function resetUserPassword(
  db: Db,
  email: string,
  newPassword: string,
): Promise<PasswordResetResult> {
  if (newPassword.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`The password must have at least ${String(MIN_PASSWORD_LENGTH)} characters`);
  }
  if (newPassword === PLACEHOLDER_ADMIN_PASSWORD) {
    throw new Error('The new password cannot be the placeholder from .env.example');
  }
  const hash = await hashPassword(newPassword);
  return db.transaction().execute(async (tx) => {
    const user = await tx
      .updateTable('users')
      .set({ password_hash: hash })
      .where('email', '=', email.toLowerCase())
      .returning('id')
      .executeTakeFirst();
    if (user === undefined) throw new Error(`No account with email ${email}`);
    const revoked = await tx
      .deleteFrom('auth_sessions')
      .where('user_id', '=', user.id)
      .executeTakeFirst();
    return { revokedSessions: Number(revoked.numDeletedRows) };
  });
}
