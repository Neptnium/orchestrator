import { z } from 'zod';
import type { SessionEventType } from './events.js';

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
 * Computes the session status after an event, as a projection of the log.
 *
 * @remarks
 * Shared by the server (which stores the projection in `sessions.status` in
 * the same transaction as the event) and the web app (which can recompute it
 * from history). Terminal statuses never change, and `stopping` is only left
 * for a terminal status, so a late runner event cannot revive a session.
 *
 * @param current - Status before the event.
 * @param type - Type of the event being applied.
 * @returns Status after the event.
 */
export function nextSessionStatus(current: SessionStatus, type: SessionEventType): SessionStatus {
  if (isTerminalSessionStatus(current)) return current;
  switch (type) {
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
      return 'provisioning';
    case 'session.ready':
    case 'turn.completed':
      return 'ready';
    case 'turn.started':
    case 'permission.resolved':
      return 'running';
    case 'permission.requested':
      return 'waiting_permission';
    default:
      return current;
  }
}
