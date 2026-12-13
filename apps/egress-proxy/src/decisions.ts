import { readFile } from 'node:fs/promises';
import {
  type EgressDecision,
  type EgressDecisionRequest,
  EgressDecisionSchema,
} from '@app/protocol';

/** Asks whether a client may reach a destination. */
export type Decide = (request: EgressDecisionRequest) => Promise<EgressDecision>;

/** Longest wait for the server's answer, in milliseconds. */
export const DECISION_TIMEOUT_MS = 5_000;

/**
 * Asks the server's decision route (`EGRESS_DECISION_PATH`).
 *
 * @remarks
 * The proxy's own environment has no proxy variable, so `fetch` goes
 * straight to the server, on the restricted network. Each question carries
 * the credential the server wrote to `tokenFile` at its start, read again
 * each time, so a restarted server's new credential is picked up at once.
 *
 * @param url - URL of the decision route.
 * @param tokenFile - File holding the proxy's credential (`ORCH_EGRESS_TOKEN_FILE`).
 * @param timeoutMs - Longest wait for the answer.
 * @returns A {@link Decide} function. It throws when the server cannot be
 *   reached, answers an error or something that is not a decision: the
 *   proxy then refuses the connection (fail closed).
 */
export function serverDecide(
  url: string,
  tokenFile: string,
  timeoutMs: number = DECISION_TIMEOUT_MS,
): Decide {
  return async (request) => {
    const token = (await readFile(tokenFile, 'utf8')).trim();
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`decision route answered ${String(response.status)}`);
    }
    return EgressDecisionSchema.parse(await response.json());
  };
}

/**
 * The proxy's decisions, what `main.ts` uses: one question to the server for
 * each connection, nothing kept or shared.
 *
 * @remarks
 * An answer is about the sandbox that had the client's address when the
 * server looked: Docker hands a released address to the next container, so
 * sharing an answer, even one still on its way, between two connections
 * from the same address could give one sandbox another's permissions.
 *
 * @param url - URL of the decision route.
 * @param tokenFile - File holding the proxy's credential.
 * @returns A {@link Decide} function.
 */
export function proxyDecisions(url: string, tokenFile: string): Decide {
  return serverDecide(url, tokenFile);
}
