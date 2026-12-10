import type { SandboxStatus, SessionStatus } from '@app/protocol';

/** Color family of a status badge. */
export type StatusTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

/** Human-readable label of each session status. */
export const SESSION_STATUS_LABELS: Record<SessionStatus, string> = {
  provisioning: 'Provisioning',
  ready: 'Ready',
  running: 'Running',
  waiting_permission: 'Waiting for permission',
  stopping: 'Stopping',
  stopped: 'Stopped',
  crashed: 'Crashed',
  failed: 'Failed',
};

/** Badge tone of each session status: crashed and failed are red. */
export const SESSION_STATUS_TONES: Record<SessionStatus, StatusTone> = {
  provisioning: 'neutral',
  ready: 'success',
  running: 'info',
  waiting_permission: 'warning',
  stopping: 'neutral',
  stopped: 'neutral',
  crashed: 'danger',
  failed: 'danger',
};

/** Badge tone of each sandbox status. */
export const SANDBOX_STATUS_TONES: Record<SandboxStatus, StatusTone> = {
  provisioning: 'neutral',
  starting: 'neutral',
  running: 'success',
  stopping: 'neutral',
  stopped: 'neutral',
  crashed: 'danger',
  failed: 'danger',
};

/**
 * Tells whether the composer accepts prompts in this status.
 *
 * @remarks
 * Prompts are accepted while a turn runs: the runner queues them.
 *
 * @param status - Session status.
 * @returns True for `ready`, `running` and `waiting_permission`.
 */
export function canSendPrompt(status: SessionStatus): boolean {
  return status === 'ready' || status === 'running' || status === 'waiting_permission';
}

/**
 * Tells whether a turn is in progress, so it can be cancelled.
 *
 * @param status - Session status.
 * @returns True for `running` and `waiting_permission`.
 */
export function isTurnRunning(status: SessionStatus): boolean {
  return status === 'running' || status === 'waiting_permission';
}
