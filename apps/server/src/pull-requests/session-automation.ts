import { SESSION_AUTOMATION_OFF, type SessionAutomation } from '@app/protocol';
import type { SessionRow } from '../db/schema.js';

/**
 * Reads a session's automation toggles.
 *
 * @remarks
 * The one place where the pull request sync reads them. They live in
 * `sessions.automation`, a column the session API owns (its defaults and
 * its `PATCH`); the sync only reads it, with the session row locked. A
 * toggle the stored value does not name is off.
 *
 * @param session - The session row.
 * @returns Every toggle.
 */
export function automationOf(session: Pick<SessionRow, 'automation'>): SessionAutomation {
  return { ...SESSION_AUTOMATION_OFF, ...session.automation };
}
