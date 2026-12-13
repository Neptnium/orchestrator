import { setTimeout as delay } from 'node:timers/promises';
import { turnAdmissionPath } from '@app/protocol';
import type { EnvironmentEndpoint } from '../environment/project-environment.js';

/**
 * Confirms that preceding events are recorded and the queued turn is within budget.
 * @param endpoint - Server URL and runner bearer token.
 * @param sessionId - Session whose prompt will start.
 * @param commandId - The queued prompt command.
 * @param throughSeq - Wait for the server to apply events through this sequence.
 * @param signal - Session shutdown signal.
 * @returns A refusal reason, or null when the turn was admitted.
 */
export async function admitTurn(
  endpoint: EnvironmentEndpoint,
  sessionId: string,
  commandId: string,
  throughSeq: number,
  signal: AbortSignal,
): Promise<'budget_exhausted' | 'admission_unavailable' | null> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  while (!deadline.aborted) {
    try {
      const response = await fetch(`${endpoint.serverUrl}${turnAdmissionPath(sessionId)}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${endpoint.runnerToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ commandId, throughSeq }),
        redirect: 'error',
        signal: AbortSignal.any([deadline, AbortSignal.timeout(5_000)]),
      });
      await response.body?.cancel();
      if (response.status === 204) return null;
      if (response.status === 429) return 'budget_exhausted';
      if (response.status !== 409 && response.status < 500) break;
    } catch {
      // Retry while the server is reconnecting or still committing events.
    }
    await delay(250, undefined, { signal: deadline }).catch(() => undefined);
  }
  return 'admission_unavailable';
}
