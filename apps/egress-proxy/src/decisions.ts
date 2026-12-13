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

/** Most answers the cache keeps. */
const MAX_CACHED_DECISIONS = 10_000;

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
 * Shares one question between concurrent connections, and keeps an answer
 * for the time it allows (`ttlSeconds`): none with today's server, which
 * answers 0 because an address can change hands.
 *
 * @remarks
 * A package manager opens dozens of connections to the same host: one
 * question per client, host and port every few seconds. A failed question
 * is not cached. Memory only and bounded; the server stays the only place
 * the policy lives.
 */
export class DecisionCache {
  private readonly answers = new Map<string, { decision: EgressDecision; expiresAt: number }>();
  private readonly pending = new Map<string, Promise<EgressDecision>>();

  /**
   * Creates the cache.
   *
   * @param ask - How to ask the server.
   * @param now - Clock in milliseconds (tests replace it).
   */
  constructor(
    private readonly ask: Decide,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /**
   * Answers from the cache, or asks the server once for concurrent callers.
   *
   * @param request - Client address and normalized destination.
   * @returns The decision.
   * @throws Error when the server cannot answer.
   */
  readonly decide: Decide = async (request) => {
    const key = `${request.address}|${request.host}|${String(request.port)}`;
    const cached = this.answers.get(key);
    if (cached !== undefined && cached.expiresAt > this.now()) return cached.decision;
    const asked = this.pending.get(key);
    if (asked !== undefined) return asked;
    const question = this.ask(request);
    this.pending.set(key, question);
    try {
      const decision = await question;
      this.store(key, decision);
      return decision;
    } finally {
      this.pending.delete(key);
    }
  };

  /**
   * Keeps an answer for its time to live, dropping expired ones, then the
   * oldest, beyond the bound.
   *
   * @param key - Client, host and port.
   * @param decision - The server's answer.
   */
  private store(key: string, decision: EgressDecision): void {
    if (decision.ttlSeconds === 0) return;
    const now = this.now();
    this.answers.delete(key);
    this.answers.set(key, { decision, expiresAt: now + decision.ttlSeconds * 1000 });
    if (this.answers.size <= MAX_CACHED_DECISIONS) return;
    for (const [other, entry] of this.answers) {
      if (entry.expiresAt <= now) this.answers.delete(other);
    }
    while (this.answers.size > MAX_CACHED_DECISIONS) {
      const oldest = this.answers.keys().next().value;
      if (oldest === undefined) break;
      this.answers.delete(oldest);
    }
  }
}
