import {
  type EventBody,
  INITIAL_SESSION_ACTIVITY,
  nextSessionActivity,
  nextSessionStatus,
  trackSessionPermissions,
  type SessionActivity,
  type SessionStatus,
  type WorkerWaitingReason,
} from '@app/protocol';

/*
 * When does a worker "start to wait"? A pure fold of its events, so the
 * decision is the same whether the events are read one batch at a time or
 * all at once after a restart.
 */

/** Where the fold of a worker's log stands. */
export interface WorkerFoldState {
  /** Every event up to this seq was folded. */
  checkedSeq: number;
  /** Status the events give at `checkedSeq`. */
  status: SessionStatus;
  /** Activity the events give at `checkedSeq`. */
  activity: SessionActivity;
  /** Permission identities still open at the cursor. */
  pendingPermissionIds: ReadonlySet<string>;
  /** Whether a lost runner's replacement has yet to become ready. */
  recovering: boolean;
}

/** An event as the fold reads it: its seq, its type and its payload. */
export type FoldedEvent = EventBody & {
  /** Seq of the event in the worker's log. */
  seq: number;
};

/** A worker that started to wait and still does at the end of the events folded. */
export interface WorkerWait {
  /** Why it waits: the activity it entered. */
  reason: WorkerWaitingReason;
  /** The event that made it wait. */
  event: FoldedEvent;
}

/** The fold of a worker nobody read yet: before its first event. */
export const INITIAL_WORKER_FOLD: WorkerFoldState = {
  checkedSeq: 0,
  status: 'provisioning',
  activity: INITIAL_SESSION_ACTIVITY,
  pendingPermissionIds: new Set<string>(),
  recovering: false,
};

/**
 * Tells whether entering an activity means the worker waits, and why.
 *
 * @remarks
 * `needs_input`: a permission request waits for the user. `failed`: its turn
 * or the session failed. `idle` only after a turn (`turn.completed`): a
 * worker that becomes idle because its agent just started (`session.ready`)
 * has done nothing to report.
 *
 * @param activity - The activity entered.
 * @param event - The event that changed the activity.
 * @returns The reason, or null when the worker goes on by itself.
 */
function waitingReasonOf(
  activity: SessionActivity,
  event: FoldedEvent,
): WorkerWaitingReason | null {
  switch (activity) {
    case 'needs_input':
      return event.type === 'permission.requested' ? 'needs_input' : null;
    case 'failed':
      return 'failed';
    case 'idle':
      return event.type === 'turn.completed' ? 'idle' : null;
    default:
      return null;
  }
}

/**
 * Folds more events of a worker into its status and activity, and tells
 * whether it started to wait.
 *
 * @remarks
 * The same projection as the server stores (`nextSessionStatus`,
 * `nextSessionActivity`), replayed from where the last fold stopped. "Once
 * per change" comes from here: a wait is reported for the event at which
 * the activity changed to a waiting one, and forgotten as soon as it changes
 * again. A second permission request while one already waits changes
 * nothing, so it reports nothing.
 *
 * @param state - Where the fold stands.
 * @param wait - The wait found in the events folded so far in this pass, or null.
 * @param events - The next events, in seq order.
 * @returns The new state, and the wait the worker is in at its end, if it
 *   entered it during this pass.
 */
export function foldWorkerWait(
  state: WorkerFoldState,
  wait: WorkerWait | null,
  events: readonly FoldedEvent[],
): { state: WorkerFoldState; wait: WorkerWait | null } {
  let current = state;
  let entered = wait;
  const pendingPermissionIds = new Set(state.pendingPermissionIds);
  for (const event of events) {
    trackSessionPermissions(pendingPermissionIds, event);
    const status = nextSessionStatus(current.status, event.type, pendingPermissionIds.size > 0);
    const activity = nextSessionActivity(current.activity, status, event);
    const samePermissionWait = current.activity === 'needs_input' && activity === 'blocked';
    // Keep the turn's idle fallback so delivery can check the parent's report capability.
    const waitingAfterTurn =
      current.activity === 'idle' && activity === 'needs_input' && event.type === 'worker.activity';
    if (activity !== current.activity && !samePermissionWait && !waitingAfterTurn) {
      const reason =
        current.recovering && event.type === 'session.ready' && activity === 'idle'
          ? 'failed'
          : waitingReasonOf(activity, event);
      entered = reason === null ? null : { reason, event };
    }
    const recovering =
      status === 'provisioning' && (current.recovering || event.type === 'session.recovering');
    current = { checkedSeq: event.seq, status, activity, pendingPermissionIds, recovering };
  }
  return { state: current, wait: entered };
}
