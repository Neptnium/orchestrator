import { setTimeout as delay } from 'node:timers/promises';
import { turnAdmissionPath } from '@app/protocol';
import type { EnvironmentEndpoint } from '../environment/project-environment.js';

const INITIAL_RETRY_DELAY_MS = 250;
const MAX_RETRY_DELAY_MS = 5_000;

/**
 * Confirms that preceding events are recorded and the queued turn is within budget.
 * @param endpoint - Server URL and runner bearer token.
 * @param sessionId - Session whose prompt will start.
 * @param commandId - The queued prompt command.
 * @param throughSeq - Wait for the server to apply events through this sequence.
 * @param signal - Session shutdown signal.
 * @returns Admission, a definitive refusal, or an aborted check on shutdown.
 */
export async function admitTurn(
  endpoint: EnvironmentEndpoint,
  sessionId: string,
  commandId: string,
  throughSeq: number,
  signal: AbortSignal,
): Promise<'budget_exhausted' | 'admission_unavailable' | 'aborted' | null> {
  let retryDelayMs = INITIAL_RETRY_DELAY_MS;
  while (!signal.aborted) {
    try {
      const response = await fetch(`${endpoint.serverUrl}${turnAdmissionPath(sessionId)}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${endpoint.runnerToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ commandId, throughSeq }),
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
      });
      await response.body?.cancel();
      signal.throwIfAborted();
      if (response.status === 204) return null;
      if (response.status === 429) return 'budget_exhausted';
      if (response.status !== 409 && response.status < 500) return 'admission_unavailable';
    } catch {
      // Retry while the server is reconnecting or still committing events.
    }
    await delay(retryDelayMs, undefined, { signal }).catch(() => undefined);
    retryDelayMs = Math.min(retryDelayMs * 2, MAX_RETRY_DELAY_MS);
  }
  return 'aborted';
}
