import { insertAuditEvent, SYSTEM_ACTOR } from '../audit/audit-record.js';
import { PLACEHOLDER_ADMIN_PASSWORD } from '../config/config.js';
import type { Db } from '../db/database.js';
import { hashPassword } from './password.js';

/** Shortest accepted password, in characters (same rule as `ORCH_ADMIN_PASSWORD`). */
export const MIN_PASSWORD_LENGTH = 8;

/**
 * Checks a new password against the rules every way of setting one applies
 * (password reset, first-run setup): at least {@link MIN_PASSWORD_LENGTH}
 * characters, and not the `.env.example` placeholder.
 *
 * @param password - Proposed password.
 * @returns Why the password is refused, or null when it is accepted.
 */
export function newPasswordProblem(password: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `The password must have at least ${String(MIN_PASSWORD_LENGTH)} characters`;
  }
  if (password === PLACEHOLDER_ADMIN_PASSWORD) {
    return 'The new password cannot be the placeholder from .env.example';
  }
  return null;
}

/** Outcome of a password reset. */
export interface PasswordResetResult {
  /** Login sessions of the account that were revoked. */
  revokedSessions: number;
  /** Whether the reset was recorded in the audit log (false: the caller logs the loss). */
  audited: boolean;
}

/**
 * Replaces a user's password and revokes their login sessions and push subscriptions.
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
 * Every reset, and every refused one, is recorded in the audit log
 * (`auth.password_reset`, actor `system`: an operator ran the command) once
 * its transaction is over; a record that cannot be written does not undo
 * the reset ({@link PasswordResetResult.audited}).
 *
 * @param db - Database.
 * @param email - Account email (case-insensitive).
 * @param newPassword - New password.
 * @returns How many login sessions were revoked, and whether the reset was recorded.
 * @throws Error when the password is too short or the placeholder, or the account does not exist.
 */
export async function resetUserPassword(
  db: Db,
  email: string,
  newPassword: string,
): Promise<PasswordResetResult> {
  const record = (
    outcome: 'success' | 'failure',
    userId: string | null,
    metadata: Record<string, unknown>,
  ): Promise<boolean> =>
    insertAuditEvent(db, {
      action: 'auth.password_reset',
      actor: SYSTEM_ACTOR,
      target: { kind: 'user', id: userId },
      outcome,
      metadata: { email: email.toLowerCase(), ...metadata },
    }).catch(() => false);
  const problem = newPasswordProblem(newPassword);
  if (problem !== null) {
    await record('failure', null, { reason: 'password_rules' });
    throw new Error(problem);
  }
  const hash = await hashPassword(newPassword);
  const reset = await db.transaction().execute(async (tx) => {
    const user = await tx
      .updateTable('users')
      .set({ password_hash: hash })
      .where('email', '=', email.toLowerCase())
      .returning('id')
      .executeTakeFirst();
    if (user === undefined) return null;
    const revoked = await tx
      .deleteFrom('auth_sessions')
      .where('user_id', '=', user.id)
      .executeTakeFirst();
    await tx.deleteFrom('push_subscriptions').where('user_id', '=', user.id).execute();
    return { userId: user.id, revokedSessions: Number(revoked.numDeletedRows) };
  });
  if (reset === null) {
    await record('failure', null, { reason: 'unknown_account' });
    throw new Error(`No account with email ${email}`);
  }
  const audited = await record('success', reset.userId, { revokedSessions: reset.revokedSessions });
  return { revokedSessions: reset.revokedSessions, audited };
}
