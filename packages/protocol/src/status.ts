import { z } from 'zod';
import type { EventBody, SessionEventType } from './events.js';

/** Every status a session can be in. */
export const SESSION_STATUSES = [
  'provisioning',
  'ready',
  'running',
  'waiting_permission',
  'stopping',
  'stopped',
  'crashed',
  'failed',
] as const;

/** Schema of a session status. */
export const SessionStatusSchema = z.enum(SESSION_STATUSES);

/**
 * Status of a session.
 *
 * @remarks
 * `provisioning`: sandbox being created or runner not attached yet.
 * `ready`: waiting for a prompt. `running`: a turn is in progress.
 * `waiting_permission`: a turn waits for the user's answer.
 * `stopping`: stop requested. `stopped`, `crashed`, `failed`: terminal.
 */
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

/** Every status a sandbox can be in. */
export const SANDBOX_STATUSES = [
  'idle_stopping',
  'sleeping',
  'waking',
  'wake_failed',
  'provisioning',
  'starting',
  'running',
  'stopping',
  'stopped',
  'crashed',
  'failed',
] as const;

/** Schema of a sandbox status. */
export const SandboxStatusSchema = z.enum(SANDBOX_STATUSES);

/**
 * Status of a sandbox.
 *
 * @remarks
 * `provisioning`: row created, container not created yet. `starting`:
 * container started, runner not connected yet. `running`: runner connected
 * at least once. `stopping`: removal in progress. `stopped`, `crashed`,
 * `failed`: terminal.
 */
export type SandboxStatus = z.infer<typeof SandboxStatusSchema>;

/** Session statuses after which the session never changes again. */
export const TERMINAL_SESSION_STATUSES: readonly SessionStatus[] = ['stopped', 'crashed', 'failed'];

/** Sandbox statuses after which the sandbox never changes again. */
export const TERMINAL_SANDBOX_STATUSES: readonly SandboxStatus[] = ['stopped', 'crashed', 'failed'];

/**
 * Tells whether a session status is terminal.
 *
 * @param status - Session status.
 * @returns True for `stopped`, `crashed` and `failed`.
 */
export function isTerminalSessionStatus(status: SessionStatus): boolean {
  return TERMINAL_SESSION_STATUSES.includes(status);
}

/**
 * Updates the open permission identities of the current turn.
 *
 * @param pending - Open permissions, updated in place by the fold.
 * @param event - Next event in sequence order.
 */
export function trackSessionPermissions(pending: Set<string>, event: EventBody): void {
  switch (event.type) {
    case 'permission.requested':
    case 'permission.resolved': {
      const key = JSON.stringify([event.payload.turnId, event.payload.requestId]);
      if (event.type === 'permission.requested') pending.add(key);
      else pending.delete(key);
      break;
    }
    case 'session.created':
    case 'session.restarted':
    case 'session.ready':
    case 'session.recovering':
    case 'turn.started':
    case 'turn.completed':
    case 'session.detached':
    case 'session.stopped':
    case 'session.crashed':
    case 'session.failed':
      pending.clear();
      break;
    default:
      break;
  }
}

/**
 * Computes the session status after an event, as a projection of the log.
 *
 * @remarks
 * Shared by the server (which stores the projection in `sessions.status` in
 * the same transaction as the event) and the web app (which can recompute it
 * from history). Only a server restart event can leave a terminal status. `stopping` is only left
 * for a terminal status, so a late runner event cannot revive a session.
 *
 * @param current - Status before the event.
 * @param type - Type of the event being applied.
 * @param permissionsPending - Whether any requests remain open after applying the event.
 * @returns Status after the event.
 */
export function nextSessionStatus(
  current: SessionStatus,
  type: SessionEventType,
  permissionsPending = type === 'permission.requested',
): SessionStatus {
  if (type === 'session.restarted' && isTerminalSessionStatus(current)) return 'provisioning';
  if (isTerminalSessionStatus(current)) return current;
  switch (type) {
    case 'session.detached':
      return 'stopping';
    case 'session.stopped':
      return 'stopped';
    case 'session.crashed':
      return 'crashed';
    case 'session.failed':
      return 'failed';
    default:
      break;
  }
  if (current === 'stopping') return current;
  switch (type) {
    case 'session.created':
    case 'session.recovering':
      return 'provisioning';
    case 'session.ready':
    case 'turn.completed':
      return 'ready';
    case 'turn.started':
      return 'running';
    case 'permission.requested':
      return 'waiting_permission';
    case 'permission.resolved':
      return permissionsPending
        ? 'waiting_permission'
        : current === 'waiting_permission'
          ? 'running'
          : current;
    default:
      return current;
  }
}
