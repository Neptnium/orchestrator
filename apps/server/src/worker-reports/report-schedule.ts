import type { WorkerReportState } from '@app/protocol';

const SETTLEMENT_MS = 5 * 60_000;
const EARLY_FLUSH_DEBOUNCE_MS = 15_000;
const INFORMATIONAL_FALLBACK_MS = 60 * 60_000;

/** Report facts that determine when the parent's pending batch can be sent. */
export interface PendingReport {
  /** Worker that filed the report. */
  sessionId: string;
  /** Coordination state the worker reported. */
  state: WorkerReportState;
  /** Server time when the report arrived. */
  createdAt: Date;
}

/** A worker in the parent orchestrator's scope. */
export interface SettlementWorker {
  /** Session ID. */
  id: string;
  /** Whether the sandbox and agent are still doing work or provisioning. */
  working: boolean;
  /** Last observed change, used to debounce recently settled workers. */
  changedAt: Date;
}

/**
 * Computes the earliest eligible delivery time for a nonempty pending batch.
 *
 * A done report allows early delivery once other workers settle. The debounce
 * starts at the most recent report of completion or sibling activity change.
 * The first completion bounds the wait even if a sibling keeps working.
 * @param reports - Current pending rows in the parent session's lane.
 * @param workers - Workers assigned to that parent.
 * @returns Timestamp in milliseconds, or infinity if there are no reports.
 */
export function reportDeliveryAt(
  reports: readonly PendingReport[],
  workers: readonly SettlementWorker[],
): number {
  let deadline = Infinity;
  let settledAt = -Infinity;
  const completed = new Set<string>();
  for (const { state, createdAt, sessionId } of reports) {
    const filedAt = createdAt.getTime();
    switch (state) {
      case 'blocked':
      case 'needs_input':
      case 'stuck':
        deadline = Math.min(deadline, filedAt);
        break;
      case 'done':
        deadline = Math.min(deadline, filedAt + SETTLEMENT_MS);
        settledAt = Math.max(settledAt, filedAt);
        completed.add(sessionId);
        break;
      case 'checkpoint':
      case 'waiting':
        deadline = Math.min(deadline, filedAt + INFORMATIONAL_FALLBACK_MS);
        break;
    }
  }
  if (completed.size === 0) return deadline;
  for (const worker of workers) {
    if (completed.has(worker.id)) continue;
    if (worker.working) return deadline;
    settledAt = Math.max(settledAt, worker.changedAt.getTime());
  }
  return Math.min(deadline, settledAt + EARLY_FLUSH_DEBOUNCE_MS);
}
