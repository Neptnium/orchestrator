import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';

/** A JSON-RPC error object. */
export interface RpcError {
  /** Error code. */
  code: number;
  /** Human-readable message. */
  message: string;
  /** Optional details. */
  data?: unknown;
}

/** Error thrown when a request is answered with an error or the connection closes. */
export class RpcRequestError extends Error {
  /**
   * Creates the error.
   *
   * @param method - Method that failed.
   * @param error - Error object from the peer.
   */
  constructor(
    readonly method: string,
    readonly error: RpcError,
  ) {
    super(`${method} failed: ${error.message} (code ${error.code.toString()})`);
    this.name = 'RpcRequestError';
  }
}

/** Handler of a request sent by the peer; its result (or thrown error) is the response. */
export type RequestHandler = (method: string, params: unknown) => Promise<unknown>;

/** Handler of a notification sent by the peer. */
export type NotificationHandler = (method: string, params: unknown) => void;

interface Pending {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

/**
 * Minimal bidirectional JSON-RPC over newline-delimited JSON, as spoken by
 * `codex app-server` (which omits the `"jsonrpc": "2.0"` field).
 *
 * @remarks
 * Messages are processed in arrival order. Requests from the peer run
 * concurrently (an approval request waits for the user while notifications
 * keep flowing).
 */
export class JsonLineRpc {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private closed = false;
  /** Resolves when the input ends. */
  readonly ended: Promise<void>;

  /**
   * Starts reading from the peer.
   *
   * @param input - Bytes from the peer (its stdout).
   * @param output - Bytes to the peer (its stdin).
   * @param handlers - Request and notification handlers.
   */
  constructor(
    input: Readable,
    private readonly output: Writable,
    private readonly handlers: { onRequest: RequestHandler; onNotification: NotificationHandler },
  ) {
    const lines = createInterface({ input, crlfDelay: Infinity });
    lines.on('line', (line) => {
      this.onLine(line);
    });
    this.ended = new Promise((resolve) => {
      lines.once('close', () => {
        this.fail({ code: -32000, message: 'connection closed' });
        resolve();
      });
    });
  }

  /**
   * Sends a request and waits for its response.
   *
   * @param method - Method name.
   * @param params - Parameters.
   * @returns The result.
   * @throws RpcRequestError when the peer answers with an error or the connection closes.
   */
  request<T = unknown>(method: string, params: unknown): Promise<T> {
    if (this.closed) {
      return Promise.reject(
        new RpcRequestError(method, { code: -32000, message: 'connection closed' }),
      );
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { method, resolve: resolve as (value: unknown) => void, reject });
      this.write({ id, method, params });
    });
  }

  /**
   * Sends a notification.
   *
   * @param method - Method name.
   * @param params - Parameters.
   */
  notify(method: string, params: unknown): void {
    this.write({ method, params });
  }

  /** Stops accepting responses; pending requests fail. */
  close(): void {
    this.fail({ code: -32000, message: 'connection closed' });
  }

  private onLine(line: string): void {
    if (line.trim() === '') return;
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const { id, method } = message;
    if (typeof method === 'string' && id !== undefined) {
      void this.answer(id, method, message.params);
    } else if (typeof method === 'string') {
      this.handlers.onNotification(method, message.params);
    } else if (typeof id === 'number') {
      const pending = this.pending.get(id);
      if (pending === undefined) return;
      this.pending.delete(id);
      if (message.error !== undefined && message.error !== null) {
        pending.reject(new RpcRequestError(pending.method, message.error as RpcError));
      } else {
        pending.resolve(message.result);
      }
    }
  }

  private async answer(id: unknown, method: string, params: unknown): Promise<void> {
    try {
      const result = await this.handlers.onRequest(method, params);
      this.write({ id, result });
    } catch (error) {
      const rpcError =
        error instanceof RpcRequestError
          ? error.error
          : { code: -32603, message: error instanceof Error ? error.message : 'internal error' };
      this.write({ id, error: rpcError });
    }
  }

  private write(message: object): void {
    if (this.closed || this.output.destroyed) return;
    this.output.write(`${JSON.stringify(message)}\n`);
  }

  private fail(error: RpcError): void {
    this.closed = true;
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      pending.reject(new RpcRequestError(pending.method, error));
    }
  }
}
