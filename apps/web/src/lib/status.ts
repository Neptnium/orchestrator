import type { SandboxStatus, SessionActivity, SessionStatus } from '@app/protocol';
import type { StatusTone } from '../ui/tone';

/**
 * Label of each sidebar activity state (the protocol's `SessionActivity`,
 * derived from the status and the events), in the V2 wording.
 */
export const SESSION_ACTIVITY_LABELS: Record<SessionActivity, string> = {
  starting: 'Starting',
  working: 'Working',
  needs_input: 'Needs your input',
  blocked: 'Permission needed',
  disconnected: 'Sandbox offline',
  idle: 'Idle',
  failed: 'Failed',
  stopping: 'Stopping',
  stopped: 'Stopped',
};

/** Status hue of each activity state (SPEC.md "Status colours"). */
export const SESSION_ACTIVITY_TONES: Record<SessionActivity, StatusTone> = {
  starting: 'idle',
  working: 'blue',
  needs_input: 'orange',
  blocked: 'orange',
  disconnected: 'idle',
  idle: 'idle',
  failed: 'red',
  stopping: 'idle',
  stopped: 'idle',
};

/**
 * Label of each session status, in the V2 wording (docs/design/v2/SPEC.md:
 * "Working", "Needs your input", "Idle").
 */
export const SESSION_STATUS_LABELS: Record<SessionStatus, string> = {
  provisioning: 'Starting',
  ready: 'Idle',
  running: 'Working',
  waiting_permission: 'Needs your input',
  stopping: 'Stopping',
  stopped: 'Stopped',
  crashed: 'Crashed',
  failed: 'Failed',
};

/** Status hue of each session status (SPEC.md "Status colours"). */
export const SESSION_STATUS_TONES: Record<SessionStatus, StatusTone> = {
  provisioning: 'idle',
  ready: 'idle',
  running: 'blue',
  waiting_permission: 'orange',
  stopping: 'idle',
  stopped: 'idle',
  crashed: 'red',
  failed: 'red',
};

/** Label of each sandbox status. */
export const SANDBOX_STATUS_LABELS: Record<SandboxStatus, string> = {
  idle_stopping: 'Going to sleep',
  sleeping: 'Sleeping',
  waking: 'Waking up',
  wake_failed: 'Wake-up failed',
  provisioning: 'Provisioning',
  starting: 'Starting',
  running: 'Running',
  stopping: 'Stopping',
  stopped: 'Stopped',
  crashed: 'Crashed',
  failed: 'Failed',
};

/** Status hue of each sandbox status. */
export const SANDBOX_STATUS_TONES: Record<SandboxStatus, StatusTone> = {
  idle_stopping: 'idle',
  sleeping: 'idle',
  waking: 'blue',
  wake_failed: 'red',
  provisioning: 'idle',
  starting: 'idle',
  running: 'green',
  stopping: 'idle',
  stopped: 'idle',
  crashed: 'red',
  failed: 'red',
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
