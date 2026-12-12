import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';

/** A JSON-RPC error object. */
export interface RpcError {
  /** Error code. */
  code: number;
  /** Human-readable message. */
  message: string;
  /** Optional details. */
  data?: unknown;
}

const RpcErrorSchema = z.object({
  code: z.int(),
  message: z.string(),
  data: z.unknown().optional(),
}) satisfies z.ZodType<RpcError>;
const Envelope = z.object({
  jsonrpc: z.literal('2.0').optional(),
  id: z.union([z.int(), z.string()]).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});

const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
const CONNECTION_CLOSED = { code: -32000, message: 'connection closed' };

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

/** Handles a peer request with its encoded frame size; the result or error becomes the reply. */
export type RequestHandler = (
  method: string,
  params: unknown,
  frameBytes: number,
) => Promise<unknown>;

/** Handles a peer notification with its encoded frame size. */
export type NotificationHandler = (method: string, params: unknown, frameBytes: number) => void;

interface Pending {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Minimal bidirectional JSON-RPC over newline-delimited JSON, as spoken by
 * `codex app-server` (which omits the `"jsonrpc": "2.0"` field).
 *
 * @remarks
 * Messages are processed in arrival order. Requests from the peer run
 * concurrently (an approval request waits for the user while notifications
 * keep flowing). Frames are limited to 8 MiB of UTF-8 before the newline.
 * A stream failure, an oversized frame or an unanswered required request closes the connection.
 */
export class JsonLineRpc {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private closed: RpcError | null = null;
  private readonly decoder = new StringDecoder('utf8');
  private line = '';
  private lineBytes = 0;
  private resolveEnded: (error: RpcError) => void = () => undefined;
  /** Resolves with the reason as soon as the connection closes. */
  readonly ended = new Promise<RpcError>((resolve) => {
    this.resolveEnded = resolve;
  });

  /**
   * Starts reading from the peer.
   *
   * @param input - Bytes from the peer (its stdout).
   * @param output - Bytes to the peer (its stdin).
   * @param handlers - Request and notification handlers.
   */
  constructor(
    private readonly input: Readable,
    private readonly output: Writable,
    private readonly handlers: { onRequest: RequestHandler; onNotification: NotificationHandler },
  ) {
    input.on('error', () => {
      this.fail({ code: -32000, message: 'input stream error' });
    });
    output.on('error', () => {
      this.fail({ code: -32000, message: 'output stream error' });
    });
    input.once('close', this.onClose).once('end', this.onEnd);
    output.once('close', this.onClose).once('finish', this.onClose);
    input.on('data', this.onData);
    if (input.destroyed || input.readableEnded || output.destroyed || output.writableEnded) {
      this.close();
    }
  }

  /**
   * Sends a request and waits for its response.
   *
   * @param method - Method name.
   * @param params - Parameters.
   * @param schema - Optional schema for the reply payload.
   * @param readDeadlineMs - Deadline for optional reads that may time out without closing the connection.
   * @returns The validated result, or the opaque result when there is no schema.
   * @throws RpcRequestError on an invalid reply, a peer error, a timeout or connection closure.
   */
  request<T = unknown>(
    method: string,
    params: unknown,
    schema?: z.ZodType<T>,
    readDeadlineMs?: number,
  ): Promise<T> {
    if (this.closed !== null) return Promise.reject(new RpcRequestError(method, this.closed));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const error = { code: -32000, message: 'request timed out' };
        if (readDeadlineMs === undefined) {
          this.fail(error);
        } else {
          this.pending.delete(id);
          reject(new RpcRequestError(method, error));
        }
      }, readDeadlineMs ?? REQUEST_TIMEOUT_MS);
      this.pending.set(id, {
        method,
        resolve: (value) => {
          if (schema === undefined) {
            resolve(value as T);
            return;
          }
          const parsed = schema.safeParse(value);
          if (parsed.success) resolve(parsed.data);
          else
            reject(
              new RpcRequestError(method, { code: -32600, message: 'invalid response payload' }),
            );
        },
        reject,
        timer,
      });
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

  /**
   * Stops reading and writing, settles pending requests and resolves {@link JsonLineRpc.ended}.
   *
   * @param error - Reason to report for pending requests and connection closure.
   */
  close(error = CONNECTION_CLOSED): void {
    this.fail(error);
  }

  private readonly onClose = (): void => {
    this.close();
  };

  private readonly onEnd = (): void => {
    this.finishLine();
    this.close();
  };

  private readonly onData = (chunk: Buffer | string): void => {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    for (let start = 0; start < bytes.length && this.closed === null;) {
      const newline = bytes.indexOf(0x0a, start);
      const end = newline === -1 ? bytes.length : newline;
      this.lineBytes += end - start;
      if (this.lineBytes > MAX_FRAME_BYTES) {
        this.fail({ code: -32000, message: 'incoming frame exceeds 8 MiB' });
        return;
      }
      this.line += this.decoder.write(bytes.subarray(start, end));
      if (newline !== -1) this.finishLine();
      start = end + 1;
    }
  };

  private finishLine(): void {
    const line = this.line + this.decoder.end();
    const frameBytes = this.lineBytes;
    this.line = '';
    this.lineBytes = 0;
    this.onLine(line, frameBytes);
  }

  private onLine(line: string, frameBytes: number): void {
    if (line.trim() === '') return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return;
    }
    const parsed = Envelope.safeParse(value);
    if (!parsed.success) return;
    const { id, method, params, result, error } = parsed.data;
    if (method !== undefined) {
      if (result !== undefined || error !== undefined) return;
      if (id !== undefined) void this.answer(id, method, params, frameBytes);
      else {
        try {
          this.handlers.onNotification(method, params, frameBytes);
        } catch {
          this.fail({ code: -32603, message: 'notification handler failed' });
        }
      }
      return;
    }
    if (typeof id !== 'number') return;
    const pending = this.pending.get(id);
    if (pending === undefined) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (params === undefined && result !== undefined && error === undefined) {
      pending.resolve(result);
      return;
    }
    const failure = RpcErrorSchema.safeParse(error);
    const responseError =
      params === undefined && result === undefined && failure.success
        ? failure.data
        : { code: -32600, message: 'invalid response envelope' };
    pending.reject(new RpcRequestError(pending.method, responseError));
  }

  private async answer(
    id: number | string,
    method: string,
    params: unknown,
    frameBytes: number,
  ): Promise<void> {
    try {
      const result = await this.handlers.onRequest(method, params, frameBytes);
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
    if (this.closed !== null) return;
    if (this.output.destroyed || this.output.writableEnded) {
      this.close();
      return;
    }
    try {
      const data = JSON.stringify(message);
      const bytes = Buffer.byteLength(data);
      if (bytes > MAX_FRAME_BYTES || this.output.writableLength + bytes > MAX_FRAME_BYTES) {
        this.fail({ code: -32000, message: 'outgoing frame or write buffer exceeds 8 MiB' });
        return;
      }
      this.output.write(`${data}\n`);
    } catch {
      this.fail({ code: -32000, message: 'could not write RPC frame' });
    }
  }

  private fail(error: RpcError): void {
    if (this.closed !== null) return;
    this.closed = error;
    this.input.off('data', this.onData).off('end', this.onEnd).off('close', this.onClose);
    this.input.pause();
    this.output.off('close', this.onClose).off('finish', this.onClose);
    this.line = '';
    // Let the driver act on connection loss before rejected requests resume.
    this.resolveEnded(error);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new RpcRequestError(pending.method, error));
    }
    this.pending.clear();
  }
}
