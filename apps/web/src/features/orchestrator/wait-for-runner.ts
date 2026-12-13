import { isTerminalSessionStatus, SessionDetailSchema, type SessionDetail } from '@app/protocol';
import { apiJson } from '../../lib/http';
import { SESSION_STATUS_LABELS } from '../../lib/status';

/** First wait between two checks, in milliseconds; doubled up to {@link MAX_INTERVAL_MS}. */
const FIRST_INTERVAL_MS = 250;

/** Longest wait between two checks, in milliseconds. */
const MAX_INTERVAL_MS = 2000;

/**
 * How long the home waits for a new orchestrator's runner, in milliseconds:
 * a cold start pulls an image and clones the repository.
 */
export const RUNNER_START_TIMEOUT_MS = 3 * 60_000;

/** Why the home stopped waiting for a runner: the session ended first, or the time ran out. */
export class RunnerWaitError extends Error {
  override readonly name = 'RunnerWaitError';
}

/**
 * Waits, aborted by the signal.
 *
 * @param ms - Milliseconds.
 * @param signal - Aborts the wait.
 * @returns A promise settled after `ms`.
 * @throws DOMException (`AbortError`) when the signal aborts.
 */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new DOMException('Wait aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new DOMException('Wait aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Tells whether the server can check the runner's attachment capability,
 * either from a connected runner or from its last connection before sleep.
 *
 * @param session - The session as `GET /api/sessions/:id` returns it.
 * @returns True when the home can submit a prompt with files for validation.
 */
export function runnerStarted(session: SessionDetail): boolean {
  const { status, sandbox } = session;
  if (
    sandbox === null ||
    status === 'provisioning' ||
    status === 'stopping' ||
    isTerminalSessionStatus(status)
  ) {
    return false;
  }
  switch (sandbox.status) {
    case 'idle_stopping':
    case 'sleeping':
    case 'waking':
    case 'wake_failed':
      return true;
    default:
      // Initial startup has a provisioning session. A later startup can queue the prompt.
      return sandbox.runnerConnected || sandbox.status === 'starting';
  }
}

/** What the home says when the runner takes too long. */
const STILL_STARTING =
  'The orchestrator is still starting. Send again in a moment: your message and files are kept.';

/**
 * Waits until the home can submit a prompt with attachments, asking
 * `GET /api/sessions/:id` at growing intervals (250 ms, doubled up to 2 s).
 *
 * @remarks
 * The server takes a prompt with attachments only once the runner announced
 * `prompt.attachments` (409 before), and a new session's runner announces it
 * when it connects. Sleeping sessions retain that capability, and the
 * prompt itself wakes the sandbox. The server can queue prompts without
 * files while the session provisions.
 *
 * Leaving the home and the deadline both cancel the check in flight, and an
 * answer that arrives after either is not taken as readiness: no prompt is
 * sent from a home that was left, and a stalled check does not hold the
 * composer past the deadline.
 *
 * @param sessionId - The session.
 * @param signal - Stops waiting (the home was left).
 * @param timeoutMs - How long to wait at most, checks included.
 * @returns The session once the server can validate attachment support.
 * @throws RunnerWaitError when the session stops or fails first, or the time
 *   runs out; ApiRequestError when a check fails; DOMException (`AbortError`)
 *   when the home was left.
 */
export async function waitForRunner(
  sessionId: string,
  signal?: AbortSignal,
  timeoutMs = RUNNER_START_TIMEOUT_MS,
): Promise<SessionDetail> {
  // One signal for both ways of stopping, and why it stopped.
  let stop: 'deadline' | 'left' | null = null;
  const controller = new AbortController();
  const halt = (why: 'deadline' | 'left'): void => {
    stop ??= why;
    controller.abort();
  };
  // Read through a call: the closures below change `stop`, which flow analysis cannot see.
  const halted = (): boolean => stop !== null;
  const stopped = (): Error =>
    stop === 'deadline'
      ? new RunnerWaitError(STILL_STARTING)
      : new DOMException('Wait aborted', 'AbortError');
  const onLeave = (): void => {
    halt('left');
  };
  const timer = setTimeout(() => {
    halt('deadline');
  }, timeoutMs);
  if (signal?.aborted === true) onLeave();
  else signal?.addEventListener('abort', onLeave, { once: true });
  const path = `/api/sessions/${encodeURIComponent(sessionId)}`;
  try {
    let interval = FIRST_INTERVAL_MS;
    for (;;) {
      if (halted()) throw stopped();
      const session = await apiJson('GET', path, SessionDetailSchema, undefined, controller.signal);
      // An answer after the home was left, or after the deadline, does not count.
      if (halted()) throw stopped();
      if (runnerStarted(session)) return session;
      if (session.status === 'stopping' || isTerminalSessionStatus(session.status)) {
        const state = SESSION_STATUS_LABELS[session.status].toLowerCase();
        throw new RunnerWaitError(
          `The orchestrator's session is ${state}: your message was not sent.`,
        );
      }
      await pause(interval, controller.signal);
      interval = Math.min(interval * 2, MAX_INTERVAL_MS);
    }
  } catch (error) {
    if (halted()) throw stopped();
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onLeave);
  }
}
