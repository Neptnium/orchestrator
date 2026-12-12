import { WebSocket } from 'ws';

/** Longest a DevTools command may take before it fails, in milliseconds. */
export const CDP_COMMAND_TIMEOUT_MS = 10_000;

/**
 * Largest DevTools message accepted, in bytes. A screenshot of a tall page
 * is the largest thing a browser sends; a message above this closes the
 * connection instead of filling the runner's memory.
 */
const MAX_CDP_MESSAGE_BYTES = 64 * 1024 * 1024;

/** An event of the DevTools protocol: a message the browser sends on its own. */
export interface CdpEvent {
  /** Name, for example `Page.frameNavigated`. */
  method: string;
  /** Parameters; an empty object when the event has none. */
  params: Record<string, unknown>;
  /** Session of the page the event is about; absent for the browser's own events. */
  sessionId?: string;
}

/** Thrown when a DevTools command fails, times out or loses its connection. */
export class CdpError extends Error {
  /**
   * Creates the error.
   *
   * @param message - What the browser answered, or what happened to the command.
   * @param reason - `protocol`: the browser refused; `timeout`; `closed`: no connection.
   */
  constructor(
    message: string,
    readonly reason: 'protocol' | 'timeout' | 'closed',
  ) {
    super(message);
    this.name = 'CdpError';
  }
}

/** A command waiting for its answer. */
interface PendingCommand {
  resolve: (result: unknown) => void;
  reject: (error: CdpError) => void;
  timer: NodeJS.Timeout;
}

/**
 * A connection to a browser's DevTools endpoint (the Chrome DevTools
 * Protocol over a WebSocket), with "flat" sessions: every message of a page
 * carries that page's `sessionId`.
 *
 * @remarks
 * Only what the runner needs: send a command and wait for its answer, and
 * listen to events. It never sends an `Origin` header, which a browser
 * refuses on this endpoint: a web page cannot open this connection.
 */
export class CdpConnection {
  private nextId = 0;
  private readonly pending = new Map<number, PendingCommand>();
  private readonly listeners = new Set<(event: CdpEvent) => void>();
  private open = true;
  /** Resolves when the connection closed, for any reason. */
  readonly closed: Promise<void>;

  private constructor(private readonly socket: WebSocket) {
    this.closed = new Promise((resolve) => {
      socket.once('close', () => {
        this.open = false;
        for (const [id, command] of this.pending) {
          clearTimeout(command.timer);
          this.pending.delete(id);
          command.reject(new CdpError('The browser connection closed', 'closed'));
        }
        resolve();
      });
    });
    socket.on('error', () => {
      // 'close' follows and settles everything; an unhandled 'error' would throw.
    });
    socket.on('message', (data, isBinary) => {
      if (isBinary) return;
      let message: unknown;
      try {
        message = JSON.parse(rawToString(data));
      } catch {
        return;
      }
      this.receive(message);
    });
  }

  /**
   * Connects to a DevTools endpoint.
   *
   * @param url - WebSocket URL of the browser endpoint (`ws://127.0.0.1:…`).
   * @param timeoutMs - Longest the handshake may take.
   * @returns The open connection.
   * @throws CdpError when the endpoint does not answer in time or refuses.
   */
  static connect(url: string, timeoutMs: number): Promise<CdpConnection> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url, {
        perMessageDeflate: false,
        handshakeTimeout: timeoutMs,
        maxPayload: MAX_CDP_MESSAGE_BYTES,
      });
      const onError = (error: Error): void => {
        socket.terminate();
        reject(new CdpError(`Could not connect to the browser: ${error.message}`, 'closed'));
      };
      socket.once('error', onError);
      socket.once('open', () => {
        socket.off('error', onError);
        resolve(new CdpConnection(socket));
      });
    });
  }

  /** True until the connection closed. */
  get isOpen(): boolean {
    return this.open;
  }

  /**
   * Sends a command and waits for its answer.
   *
   * @param method - Command name, for example `Page.navigate`.
   * @param params - Its parameters.
   * @param sessionId - Session of the page it is for; absent for the browser itself.
   * @param timeoutMs - Longest to wait for the answer.
   * @returns The command's result.
   * @throws CdpError when the browser refuses the command, does not answer in
   *   time, or the connection is closed.
   */
  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs = CDP_COMMAND_TIMEOUT_MS,
  ): Promise<T> {
    if (!this.open) {
      return Promise.reject(new CdpError('The browser connection is closed', 'closed'));
    }
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CdpError(`${method} did not answer within ${timeoutMs} ms`, 'timeout'));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (result: unknown) => void, reject, timer });
      this.socket.send(
        JSON.stringify(
          sessionId === undefined ? { id, method, params } : { id, method, params, sessionId },
        ),
        (error) => {
          // Absent on success: `undefined` or `null`, depending on the Node
          // version (the types only say `undefined`).
          if (!error) return;
          const command = this.pending.get(id);
          if (command === undefined) return;
          this.pending.delete(id);
          clearTimeout(command.timer);
          command.reject(new CdpError(`Could not send ${method}: ${error.message}`, 'closed'));
        },
      );
    });
  }

  /**
   * Listens to every event of the connection.
   *
   * @param listener - Called for each event, in arrival order. It must not throw.
   * @returns A function that removes the listener.
   */
  onEvent(listener: (event: CdpEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Closes the connection; pending commands fail. */
  close(): void {
    if (this.socket.readyState === WebSocket.CLOSED) return;
    this.socket.terminate();
  }

  /**
   * Settles the command a message answers, or hands an event to the listeners.
   *
   * @param message - A decoded message.
   */
  private receive(message: unknown): void {
    if (message === null || typeof message !== 'object') return;
    const { id, method, params, sessionId, result, error } = message as {
      id?: unknown;
      method?: unknown;
      params?: unknown;
      sessionId?: unknown;
      result?: unknown;
      error?: { message?: unknown };
    };
    if (typeof id === 'number') {
      const command = this.pending.get(id);
      if (command === undefined) return;
      this.pending.delete(id);
      clearTimeout(command.timer);
      if (error !== undefined) {
        const text = typeof error.message === 'string' ? error.message : 'The browser refused';
        command.reject(new CdpError(text, 'protocol'));
      } else {
        command.resolve(result ?? {});
      }
      return;
    }
    if (typeof method !== 'string') return;
    const event: CdpEvent = {
      method,
      params:
        params !== null && typeof params === 'object' ? (params as Record<string, unknown>) : {},
      ...(typeof sessionId === 'string' ? { sessionId } : {}),
    };
    for (const listener of this.listeners) listener(event);
  }
}

/**
 * Decodes a text frame's payload.
 *
 * @param data - Frame data as delivered by `ws`.
 * @returns The UTF-8 text.
 */
function rawToString(data: WebSocket.RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return data.toString('utf8');
}
