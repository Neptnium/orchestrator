import type { SessionActivity, SessionEvent, SandboxStatus, WorkerReport } from '@app/protocol';
import type { Selectable } from 'kysely';
import type { Tx } from '../db/database.js';
import type { SessionRow, WorkerReportsTable } from '../db/schema.js';

/** Database fields used to render a report. */
export type WorkerReportRow = Pick<
  Selectable<WorkerReportsTable>,
  'id' | 'state' | 'note' | 'pr_url' | 'waiting_for_ms' | 'created_at'
>;

/**
 * Persists the report in the transaction that appends its runner event.
 * @param tx - The event ingest transaction.
 * @param session - Authenticated worker session owning the event.
 * @param event - The newly appended report event.
 */
export async function insertWorkerReport(
  tx: Tx,
  session: Pick<SessionRow, 'id' | 'owner_id' | 'project_id' | 'parent_session_id'>,
  event: Extract<SessionEvent, { type: 'worker.report' }>,
): Promise<void> {
  const { id, state, note, prUrl, waitingForMs } = event.payload;
  const parent =
    session.parent_session_id === null || session.project_id === null
      ? undefined
      : await tx
          .selectFrom('sessions')
          .select('id')
          .where('id', '=', session.parent_session_id)
          .where('role', '=', 'orchestrator')
          .where('owner_id', '=', session.owner_id)
          .where('project_id', '=', session.project_id)
          .where('archived_at', 'is', null)
          .executeTakeFirst();
  await tx
    .insertInto('worker_reports')
    .values({
      session_id: session.id,
      id,
      seq: event.seq,
      state,
      note: note ?? null,
      pr_url: prUrl ?? null,
      waiting_for_ms: waitingForMs ?? null,
      delivery_target_id: parent?.id ?? null,
      delivered_at: null,
      delivery_id: null,
    })
    .onConflict((conflict) => conflict.columns(['session_id', 'id']).doNothing())
    .execute();
}

/**
 * Maps the stored row to the public report shape.
 * @param row - Columns of the worker report.
 * @returns The report as exposed to session readers.
 */
export function toWorkerReport(row: WorkerReportRow): WorkerReport {
  return {
    id: row.id,
    state: row.state,
    createdAt: row.created_at.toISOString(),
    ...(row.note === null ? {} : { note: row.note }),
    ...(row.pr_url === null ? {} : { prUrl: row.pr_url }),
    ...(row.waiting_for_ms === null ? {} : { waitingForMs: row.waiting_for_ms }),
  };
}

/** Time a connected runner may be silent before its activity is stale. */
export const RUNNER_STALE_MS = 45_000;

/**
 * Applies sandbox liveness to activity while preserving failures and stops from the event log.
 * @param activity - Last agent activity from the event log.
 * @param status - Sandbox lifecycle status, or null before a sandbox is allocated.
 * @param connected - Whether the runner has a recorded connection.
 * @param lastSeen - Time of the last runner signal.
 * @param now - Current time for the liveness check.
 * @returns The activity to present and use for worker settlement.
 */
export function activityWithSandbox(
  activity: SessionActivity,
  status: SandboxStatus | null,
  connected: boolean,
  lastSeen: Date | null,
  now: number,
): SessionActivity {
  if (
    activity === 'failed' ||
    activity === 'stopped' ||
    activity === 'stopping' ||
    status === null
  ) {
    return activity;
  }
  switch (status) {
    case 'stopped':
      return 'stopped';
    case 'failed':
    case 'crashed':
    case 'wake_failed':
      return 'failed';
    case 'stopping':
      return 'stopping';
    case 'provisioning':
    case 'starting':
    case 'waking':
      return 'starting';
    case 'idle_stopping':
    case 'sleeping':
      return 'idle';
    case 'running':
      return connected && lastSeen !== null && now - lastSeen.getTime() < RUNNER_STALE_MS
        ? activity
        : 'disconnected';
  }
}
