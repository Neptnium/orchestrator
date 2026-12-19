import { z } from 'zod';
import type { EventBody } from './events.js';
import { nextSessionStatus, trackSessionPermissions, type SessionStatus } from './status.js';

/*
 * Session metadata shared by the sidebar, the board and the API: role,
 * activity state and display title.
 */

/** Reasons a viewer cannot currently drive a session. */
export const SessionWriteDeniedReasonSchema = z.enum(['not_collaborator', 'handoff_pending']);

/** Machine-readable reason why a viewer cannot drive a session. */
export type SessionWriteDeniedReason = z.infer<typeof SessionWriteDeniedReasonSchema>;

/**
 * Roles a session can play in a project.
 *
 * @remarks
 * `worker`: does one task on its own branch (the board's cards).
 * `orchestrator`: the project's coordinating chat, which spawns workers.
 * `reviewer`: reviews a worker's pull request. Sessions created before roles
 * existed are workers.
 */
export const SESSION_ROLES = ['worker', 'orchestrator', 'reviewer'] as const;

/** Schema of a session role. */
export const SessionRoleSchema = z.enum(SESSION_ROLES);

/** Role of a session, see {@link SESSION_ROLES}. */
export type SessionRole = z.infer<typeof SessionRoleSchema>;

/**
 * Labels of the session roles, as chat authors and badges show them.
 *
 * @remarks
 * Role names, not the product name: they never change with a rename.
 */
export const SESSION_ROLE_LABELS: Readonly<Record<SessionRole, string>> = {
  worker: 'Worker',
  orchestrator: 'Orchestrator',
  reviewer: 'Reviewer',
};

/**
 * Activity states shown by the sidebar, derived from the status and the
 * events ({@link nextSessionActivity}).
 *
 * @remarks
 * `starting`: sandbox or agent starting. `working`: a turn runs.
 * `needs_input`: a permission request waits for the user. `idle`: waiting
 * for a prompt. `failed`: the agent could not start or stopped for good
 * (fatal `agent.error`), the last turn ended in error, or the session
 * crashed or failed.
 * `stopping` and `stopped`: as the status. The sidebar's green "ready" check
 * is not an activity: it is the board state of a worker whose pull request
 * is ready ({@link deriveBoardPlacement}).
 */
export const SESSION_ACTIVITIES = [
  'starting',
  'working',
  'needs_input',
  'blocked',
  'disconnected',
  'idle',
  'failed',
  'stopping',
  'stopped',
] as const;

/** Schema of an activity state. */
export const SessionActivitySchema = z.enum(SESSION_ACTIVITIES);

/** Activity state of a session, see {@link SESSION_ACTIVITIES}. */
export type SessionActivity = z.infer<typeof SessionActivitySchema>;

/** Activity of a session that was just created. */
export const INITIAL_SESSION_ACTIVITY: SessionActivity = 'starting';

/**
 * Computes the activity state after an event.
 *
 * @remarks
 * A projection like {@link nextSessionStatus}: the server stores it with
 * the status, in the same transaction as the event, and moves
 * `lastActivityAt` to the event's `ts`.
 *
 * The status decides, except while `provisioning` and `ready`:
 * - `provisioning`: a fatal `agent.error` gives `failed` (the driver could
 *   not start: the runner then never writes `session.ready`, so the status
 *   stays `provisioning`); other events keep `failed` or give `starting`.
 * - `ready`: a fatal `agent.error` or a `turn.completed` with `error` gives
 *   `failed`, another `turn.completed` gives `idle`, and other events keep
 *   `failed` (so it lasts until the next turn starts) or give `idle`.
 *
 * @param previous - Activity before the change.
 * @param status - Session status after the change (after the event, if any).
 * @param event - The event applied, or null for a legacy migration.
 * @returns Activity after the change.
 */
export function nextSessionActivity(
  previous: SessionActivity,
  status: SessionStatus,
  event: EventBody | null,
): SessionActivity {
  if (event?.type === 'session.restarted' || event?.type === 'session.recovering') {
    return INITIAL_SESSION_ACTIVITY;
  }
  const fatal = event?.type === 'agent.error' && event.payload.fatal;
  const observed = event?.type === 'worker.activity' ? event.payload.state : undefined;
  const detaching =
    event?.type === 'worker.activity' &&
    observed === 'exited' &&
    event.payload.exitReason === 'detached';
  switch (status) {
    case 'provisioning':
      return fatal || previous === 'failed' ? 'failed' : 'starting';
    case 'running':
      if (detaching) return 'stopping';
      if (fatal || observed === 'exited') return 'failed';
      if (previous === 'failed' && event?.type !== 'turn.started' && observed !== 'active') {
        return 'failed';
      }
      return 'working';
    case 'waiting_permission':
      if (detaching) return 'stopping';
      if (fatal || observed === 'exited') return 'failed';
      return observed === 'blocked' || previous === 'blocked' ? 'blocked' : 'needs_input';
    case 'stopping':
      return 'stopping';
    case 'stopped':
      return 'stopped';
    case 'crashed':
    case 'failed':
      return 'failed';
    case 'ready':
      break;
  }
  if (detaching) return 'stopping';
  if (fatal || observed === 'exited') return 'failed';
  if (observed === 'waiting_input') return 'needs_input';
  if (event?.type === 'turn.completed') {
    return event.payload.stopReason === 'error' ? 'failed' : 'idle';
  }
  if (previous === 'needs_input' && observed !== 'idle' && event?.type !== 'session.ready') {
    return 'needs_input';
  }
  return previous === 'failed' && event?.type !== 'session.ready' ? 'failed' : 'idle';
}

/**
 * Folds a whole event log into the status and activity it ends with.
 *
 * @remarks
 * This is the same projection applied as events are stored.
 *
 * @param events - Event bodies, in seq order.
 * @returns The status and activity after the last event.
 */
export function foldSessionActivity(events: readonly EventBody[]): {
  status: SessionStatus;
  activity: SessionActivity;
} {
  let status: SessionStatus = 'provisioning';
  let activity = INITIAL_SESSION_ACTIVITY;
  const pending = new Set<string>();
  for (const event of events) {
    trackSessionPermissions(pending, event);
    status = nextSessionStatus(status, event.type, pending.size > 0);
    activity = nextSessionActivity(activity, status, event);
  }
  return { status, activity };
}

/**
 * Returns the title to show for a session.
 *
 * @param session - The session's `title` (null when never set) and `name`.
 * @returns The title, or the name when there is no title.
 */
export function sessionDisplayTitle(session: { title: string | null; name: string }): string {
  return session.title ?? session.name;
}
