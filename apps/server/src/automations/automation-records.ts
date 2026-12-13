import type { AutomationRun } from '@app/protocol';
import type { Selectable } from 'kysely';
import type { AutomationRunsTable } from '../db/schema.js';

/**
 * Maps a persisted run to the protocol response.
 * @param row - Persisted run.
 * @returns Public run metadata.
 */
export function toAutomationRun(row: Selectable<AutomationRunsTable>): AutomationRun {
  return {
    id: row.id,
    automationId: row.automation_id,
    trigger: row.trigger,
    scheduledFor: row.scheduled_for.toISOString(),
    startedAt: row.started_at.toISOString(),
    sessionId: row.session_id,
    status: row.status,
    reason: row.reason,
    message: row.message,
    finishedAt: row.finished_at?.toISOString() ?? null,
    event: row.event,
  };
}
