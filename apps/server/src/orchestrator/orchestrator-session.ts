import { ConflictException } from '@nestjs/common';
import { TERMINAL_SESSION_STATUSES } from '@app/protocol';
import type { DbOrTx } from '../db/database.js';
import { selectSessions, type SessionSummaryRow } from '../sessions/session-query.js';

/**
 * Name of the unique index that allows one live orchestrator session per
 * project and owner (migration `0012-orchestrator`).
 */
export const ORCHESTRATOR_SESSION_INDEX = 'sessions_project_orchestrator_idx';

/**
 * Thrown when a write would give a project a second live orchestrator
 * session: a creation with the `orchestrator` role, or the unarchiving of an
 * older one. Answered as 409.
 */
export class OrchestratorSessionExistsError extends ConflictException {
  constructor() {
    super('The project already has an orchestrator session');
  }
}

/**
 * Turns the database's refusal of a second orchestrator session into
 * {@link OrchestratorSessionExistsError}, and rethrows anything else.
 *
 * @remarks
 * For `.catch()` on a statement or a transaction that writes `sessions`: the
 * unique index decides, so two requests at once cannot both pass a check
 * made before the write.
 *
 * @param error - What the statement threw.
 * @throws OrchestratorSessionExistsError for a violation of {@link ORCHESTRATOR_SESSION_INDEX}.
 * @throws The error itself otherwise.
 */
export function rethrowOrchestratorConflict(error: unknown): never {
  const violation = error as { code?: unknown; constraint?: unknown } | null;
  if (violation?.code === '23505' && violation.constraint === ORCHESTRATOR_SESSION_INDEX) {
    throw new OrchestratorSessionExistsError();
  }
  throw error;
}

/**
 * Reads the orchestrator session of a project: the one session with the
 * `orchestrator` role, of the project and of the owner, that has not ended
 * and is not archived.
 *
 * @param db - Connection or transaction.
 * @param ownerId - The user.
 * @param projectId - The project.
 * @returns The session row, or undefined when the project has none.
 */
export function findOrchestratorSession(
  db: DbOrTx,
  ownerId: string,
  projectId: string,
): Promise<SessionSummaryRow | undefined> {
  return selectSessions(db)
    .where('sessions.project_id', '=', projectId)
    .where('sessions.owner_id', '=', ownerId)
    .where('sessions.role', '=', 'orchestrator')
    .where('sessions.archived_at', 'is', null)
    .where('sessions.status', 'not in', TERMINAL_SESSION_STATUSES)
    .executeTakeFirst();
}
