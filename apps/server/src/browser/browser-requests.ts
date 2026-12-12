import { randomUUID } from 'node:crypto';
import {
  BROWSER_RPC_TIMEOUT_MS,
  MAX_BROWSER_ERROR_MESSAGE_LENGTH,
  MAX_BROWSER_REQUESTS_IN_FLIGHT,
  type BrowserErrorCode,
  type BrowserRequest,
  type BrowserRequestMessage,
  type BrowserResponseMessage,
  type BrowserRpcResult,
} from '@app/protocol';
import { secrets } from '../common/secrets.js';

/** A request waiting for its `browser.response`. */
interface Pending {
  sessionId: string;
  timer: NodeJS.Timeout;
  resolve: (result: BrowserRpcResult) => void;
}

/**
 * Builds a browser error result.
 *
 * @param code - The protocol's error code.
 * @param message - Message for the user.
 * @returns The result.
 */
export function browserFailure(code: BrowserErrorCode, message: string): BrowserRpcResult {
  return { status: 'error', error: { code, message } };
}

/**
 * The browser requests waiting on one runner connection: a user's commands
 * and the start of the frame stream. A stream stop does not wait for an answer.
 *
 * @remarks
 * Like the workspace RPC: a request is sent once, never stored and never
 * resent. It ends with the runner's answer, after `BROWSER_RPC_TIMEOUT_MS`
 * (`timeout`), or when its connection closes (`runner_unavailable`), so a
 * "Back" is never applied minutes later. At most
 * `MAX_BROWSER_REQUESTS_IN_FLIGHT` wait at once; one more fails with `busy`.
 */
export class BrowserRequests {
  private readonly pending = new Map<string, Pending>();

  /**
   * Creates the requests of one connection.
   *
   * @param timeoutMs - How long to wait for an answer; the protocol's value by default.
   */
  constructor(private readonly timeoutMs = BROWSER_RPC_TIMEOUT_MS) {}

  /** Requests waiting for an answer. */
  get inFlight(): number {
    return this.pending.size;
  }

  /**
   * Sends a request once and waits for its answer, the timeout, or the end
   * of the connection.
   *
   * @param sessionId - Session whose browser is meant, already authorized.
   * @param request - The request.
   * @param send - Writes the message; returns false when the connection is gone.
   * @returns The result; never rejects.
   */
  request(
    sessionId: string,
    request: BrowserRequest,
    send: (message: BrowserRequestMessage) => boolean,
  ): Promise<BrowserRpcResult> {
    if (this.pending.size >= MAX_BROWSER_REQUESTS_IN_FLIGHT) {
      return Promise.resolve(browserFailure('busy', 'Too many browser requests in progress'));
    }
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.settle(
          requestId,
          browserFailure('timeout', 'The runner did not answer the browser request in time'),
        );
      }, this.timeoutMs);
      this.pending.set(requestId, { sessionId, timer, resolve });
      let sent: boolean;
      try {
        sent = send({ type: 'browser.request', requestId, sessionId, request });
      } catch {
        sent = false;
      }
      if (!sent) this.settle(requestId, unavailable());
    });
  }

  /**
   * Settles the request a response answers. A response nobody waits for (it
   * came late, or names another session) is ignored.
   *
   * @param message - A validated response from the same connection.
   */
  receive(message: BrowserResponseMessage): void {
    const pending = this.pending.get(message.requestId);
    if (pending?.sessionId !== message.sessionId) return;
    const { result } = message;
    this.settle(
      message.requestId,
      result.status === 'ok'
        ? result
        : browserFailure(
            result.error.code,
            // Whatever the runner wrote: no secret the server knows, and the protocol's length.
            secrets.redact(result.error.message).slice(0, MAX_BROWSER_ERROR_MESSAGE_LENGTH),
          ),
    );
  }

  /** Fails every waiting request: the connection is gone. */
  close(): void {
    for (const id of [...this.pending.keys()]) this.settle(id, unavailable());
  }

  /**
   * Resolves a waiting request.
   *
   * @param id - Request id.
   * @param result - Its result.
   */
  private settle(id: string, result: BrowserRpcResult): void {
    const pending = this.pending.get(id);
    if (pending === undefined) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    pending.resolve(result);
  }
}

/**
 * Builds the result of a request whose runner is not connected to this
 * server instance.
 *
 * @returns The `runner_unavailable` error.
 */
function unavailable(): BrowserRpcResult {
  return browserFailure('runner_unavailable', 'No connected runner for this session');
}
