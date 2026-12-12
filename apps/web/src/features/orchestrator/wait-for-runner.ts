import { isTerminalSessionStatus, type SessionDetail } from '@app/protocol';
import { SESSION_STATUS_LABELS } from '../../lib/status';
import { fetchSession } from '../session/api';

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
 * Tells whether a session's runner has started: connected, past
 * provisioning, so the server knows the capabilities it announced.
 *
 * @param session - The session as `GET /api/sessions/:id` returns it.
 * @returns True once its runner is up.
 */
export function runnerStarted(session: SessionDetail): boolean {
  return session.status !== 'provisioning' && session.sandbox?.runnerConnected === true;
}

/**
 * Waits until a session's runner has started, asking `GET /api/sessions/:id`
 * at growing intervals (250 ms, doubled up to 2 s).
 *
 * @remarks
 * The server takes a prompt with attachments only once the runner announced
 * `prompt.attachments` (409 before), and a new session's runner announces it
 * when it connects. A prompt without files needs no wait: the server queues
 * it while the session provisions.
 *
 * @param sessionId - The session.
 * @param signal - Stops waiting (the home was left).
 * @param timeoutMs - How long to wait at most.
 * @returns The session once its runner is up.
 * @throws RunnerWaitError when the session stops or fails first, or the time
 *   runs out; ApiRequestError when a check fails; DOMException (`AbortError`)
 *   when aborted.
 */
export async function waitForRunner(
  sessionId: string,
  signal?: AbortSignal,
  timeoutMs = RUNNER_START_TIMEOUT_MS,
): Promise<SessionDetail> {
  const deadline = Date.now() + timeoutMs;
  let interval = FIRST_INTERVAL_MS;
  for (;;) {
    const session = await fetchSession(sessionId);
    if (runnerStarted(session)) return session;
    if (session.status === 'stopping' || isTerminalSessionStatus(session.status)) {
      const state = SESSION_STATUS_LABELS[session.status].toLowerCase();
      throw new RunnerWaitError(
        `The orchestrator's session is ${state}: your message was not sent.`,
      );
    }
    if (Date.now() + interval > deadline) {
      throw new RunnerWaitError(
        'The orchestrator is still starting. Send again in a moment: your message and files are kept.',
      );
    }
    await pause(interval, signal);
    interval = Math.min(interval * 2, MAX_INTERVAL_MS);
  }
}
