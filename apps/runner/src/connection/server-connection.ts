import {
  FRAME_BUDGET_BYTES,
  parseServerMessage,
  SANDBOX_RUNNER_EPOCH,
  SANDBOX_RUNNER_EPOCH_HEADER,
  type RunnerMessage,
  type ServerMessage,
} from '@app/protocol';
import { secrets } from '../secrets.js';
import { WebSocket } from 'ws';
import { errorMessage, type Logger } from '../log.js';

const EVENT_BUFFER_HIGH_WATER_BYTES = 4 * FRAME_BUDGET_BYTES;

/** Timing parameters of the connection; defaults in {@link DEFAULT_CONNECTION_TIMINGS}. */
export interface ConnectionTimings {
  /** First reconnect delay; doubled after each failed attempt. */
  reconnectInitialDelayMs: number;
  /** Cap of the reconnect delay. */
  reconnectMaxDelayMs: number;
  /**
   * The connection is considered dead (and terminated) when nothing, not
   * even a ping, arrives from the server for this long. The server pings
   * every 15 s.
   */
  deadConnectionTimeoutMs: number;
  /** Maximum duration of the WebSocket opening handshake. */
  handshakeTimeoutMs: number;
}

/** Production timings: reconnect 0.5 s → 10 s with jitter, dead after 45 s of silence. */
export const DEFAULT_CONNECTION_TIMINGS: ConnectionTimings = {
  reconnectInitialDelayMs: 500,
  reconnectMaxDelayMs: 10_000,
  deadConnectionTimeoutMs: 45_000,
  handshakeTimeoutMs: 10_000,
};

/** Callbacks of a {@link ServerConnection}. */
export interface ConnectionHandlers {
  /** The socket is open; the owner must send `hello`. */
  onOpen: () => void;
  /** A valid server message arrived. */
  onMessage: (message: ServerMessage) => void;
  /** An open socket closed; a reconnect is scheduled. */
  onClose: () => void;
}

/** Everything a {@link ServerConnection} needs. */
export interface ServerConnectionOptions {
  /** Full WebSocket URL, including the runner path. */
  url: string;
  /** Bearer token. Secret: only ever put in the `Authorization` header. */
  token: string;
  /** Timings. */
  timings: ConnectionTimings;
  /** Deadline for initial connection or reconnection. Omit to keep retrying. */
  orphanStop?: { timeoutMs: number; onTimeout: () => void };
  /** Callbacks. */
  handlers: ConnectionHandlers;
  /** Logger. */
  log: Logger;
}

/**
 * The runner's WebSocket to the server: dials out, reconnects with capped
 * exponential backoff and jitter, and detects dead connections.
 *
 * @remarks
 * It knows nothing about sessions; the runner handles the protocol through
 * the handlers. The backoff resets when a `welcome` arrives (not merely on
 * open), so a server that accepts the socket and then refuses the runner
 * does not cause a tight reconnect loop.
 */
export class ServerConnection {
  private socket: WebSocket | null = null;
  private attempts = 0;
  private stopped = true;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private watchdog: NodeJS.Timeout | null = null;
  private orphanTimer: NodeJS.Timeout | null = null;

  /**
   * Creates a stopped connection; call {@link ServerConnection.start}.
   *
   * @param options - URL, token, timings, handlers and logger.
   */
  constructor(private readonly options: ServerConnectionOptions) {}

  /** True when the socket is open and frames can be sent. */
  get isOpen(): boolean {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  /**
   * True when an event frame can be queued. Check before each frame so event
   * sends can overshoot the high-water mark by at most one frame.
   */
  get canSendEvents(): boolean {
    const socket = this.socket;
    return (
      socket?.readyState === WebSocket.OPEN && socket.bufferedAmount < EVENT_BUFFER_HIGH_WATER_BYTES
    );
  }

  /**
   * Drops the current socket so that a new one is opened: the runner then
   * says hello again and the server resends what it has not seen acked.
   */
  reconnect(): void {
    this.socket?.terminate();
  }

  /** Starts connecting (and reconnecting until {@link ServerConnection.stop}). */
  start(): void {
    this.stopped = false;
    this.armOrphanTimer();
    this.connect();
  }

  /**
   * Sends a message if the socket is open.
   *
   * @param message - The message.
   * @returns False when not connected (the message is dropped; the protocol
   * resends events and commands after a reconnect).
   */
  send(message: RunnerMessage): boolean {
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN) return false;
    // Last line of defence for anything that leaves the runner (F07).
    socket.send(JSON.stringify(redactMessage(message)));
    return true;
  }

  /** Bytes waiting in the socket's send buffer; infinite when not connected. */
  get bufferedBytes(): number {
    const socket = this.socket;
    return socket?.readyState === WebSocket.OPEN ? socket.bufferedAmount : Infinity;
  }

  /**
   * Sends one binary frame (a browser frame, see docs/protocol.md) if the
   * socket is open. Never queued by the caller: it checks
   * {@link ServerConnection.bufferedBytes} first and drops the frame otherwise.
   *
   * @param frame - The encoded frame.
   * @returns False when not connected.
   */
  sendBinary(frame: Uint8Array): boolean {
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN) return false;
    socket.send(frame, { binary: true });
    return true;
  }

  /**
   * Stops reconnecting and closes the socket (gracefully, then forcibly
   * after one second).
   *
   * @returns Resolves once the socket is closed.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    this.clearOrphanTimer();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const socket = this.socket;
    if (socket === null || socket.readyState === WebSocket.CLOSED) return;
    const closed = new Promise<void>((resolve) =>
      socket.once('close', () => {
        resolve();
      }),
    );
    if (socket.readyState === WebSocket.OPEN) {
      socket.close(1000, 'runner stopping');
      const force = setTimeout(() => {
        socket.terminate();
      }, 1000);
      await closed;
      clearTimeout(force);
    } else {
      socket.terminate();
      await closed;
    }
  }

  /** Opens a new socket and wires its events. */
  private connect(): void {
    if (this.stopped) return;
    const { url, token, timings, log } = this.options;
    log.info('Connecting to the server', { url, attempt: this.attempts + 1 });
    const socket = new WebSocket(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        [SANDBOX_RUNNER_EPOCH_HEADER]: SANDBOX_RUNNER_EPOCH,
      },
      handshakeTimeout: timings.handshakeTimeoutMs,
      perMessageDeflate: false,
    });
    this.socket = socket;
    let opened = false;

    socket.on('open', () => {
      opened = true;
      log.info('Connected to the server');
      this.armWatchdog(socket);
      this.options.handlers.onOpen();
    });
    socket.on('ping', () => {
      this.armWatchdog(socket);
    });
    socket.on('message', (data, isBinary) => {
      this.armWatchdog(socket);
      if (isBinary) {
        log.warn('Ignoring a binary frame from the server');
        return;
      }
      let message: ServerMessage;
      try {
        message = parseServerMessage(rawDataToString(data));
      } catch (error) {
        log.warn('Ignoring an invalid frame from the server', { error: errorMessage(error) });
        return;
      }
      if (message.type === 'welcome' || message.type === 'agent_host.host_reply') this.attempts = 0;
      if (message.type === 'welcome') this.clearOrphanTimer();
      this.options.handlers.onMessage(message);
    });
    socket.on('error', (error) => {
      if (!this.stopped) log.warn('Server connection error', { error: error.message });
    });
    socket.on('close', (code) => {
      if (this.watchdog) clearTimeout(this.watchdog);
      this.watchdog = null;
      if (this.socket === socket) this.socket = null;
      if (opened) {
        this.armOrphanTimer();
        log.info('Disconnected from the server', { code });
        this.options.handlers.onClose();
      }
      this.scheduleReconnect();
    });
  }

  private armOrphanTimer(): void {
    const policy = this.options.orphanStop;
    if (this.stopped || this.orphanTimer !== null || policy === undefined) return;
    this.orphanTimer = setTimeout(policy.onTimeout, policy.timeoutMs);
  }

  private clearOrphanTimer(): void {
    if (this.orphanTimer !== null) clearTimeout(this.orphanTimer);
    this.orphanTimer = null;
  }

  /**
   * (Re)starts the dead-connection timer of a socket.
   *
   * @param socket - The socket whose silence is watched.
   */
  private armWatchdog(socket: WebSocket): void {
    if (this.watchdog) clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => {
      this.options.log.warn('No frame from the server for too long; reconnecting', {
        timeoutMs: this.options.timings.deadConnectionTimeoutMs,
      });
      socket.terminate();
    }, this.options.timings.deadConnectionTimeoutMs);
  }

  /** Schedules the next connection attempt with exponential backoff and jitter. */
  private scheduleReconnect(): void {
    if (this.stopped) return;
    const { reconnectInitialDelayMs, reconnectMaxDelayMs } = this.options.timings;
    const base = Math.min(reconnectMaxDelayMs, reconnectInitialDelayMs * 2 ** this.attempts);
    // Jitter in [base/2, base): runners restarted together do not reconnect in lockstep.
    const delay = Math.round(base / 2 + (Math.random() * base) / 2);
    this.attempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }
}

/**
 * Decodes a text frame's payload.
 *
 * @param data - Frame data as delivered by `ws`.
 * @returns The UTF-8 text.
 */
/**
 * Removes known secrets from what a message carries, keeping it valid.
 *
 * @remarks
 * Redacting the serialised frame as text would also rewrite protocol values
 * (an enum value or an identifier equal to a secret) and break the frame.
 * Events are redacted by their payload schema; a rejection's message is
 * free text. `event.chunk` parts are slices of an event serialised by
 * `Runner.flush`, which redacts events before it plans frames; the other
 * messages carry only protocol values.
 *
 * @param message - Message to send.
 * @returns The message to serialise.
 */
function redactMessage(message: RunnerMessage): RunnerMessage {
  switch (message.type) {
    case 'events':
      return {
        ...message,
        events: message.events.map((event) => ({
          ...event,
          payload: secrets.redactEventPayload(event.type, event.payload),
        })),
      };
    case 'command.reject':
      return { ...message, message: secrets.redact(message.message) };
    default:
      return message;
  }
}

function rawDataToString(data: WebSocket.RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return data.toString('utf8');
}
