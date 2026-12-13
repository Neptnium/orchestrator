import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { RunnerCapability, RunnerMessage, ServerMessage } from '@app/protocol';

/**
 * One runner connection, as a module that adds its own messages to it sees
 * it (the live browser, `browser/`).
 *
 * @remarks
 * A link is one WebSocket: a runner that reconnects gets another link, and a
 * link replaced by a newer connection of its sandbox no longer sends.
 */
export interface RunnerLink {
  /** Sandbox the runner serves. */
  readonly sandboxId: string;
  /** Id recorded in Postgres after hello. */
  readonly connectionId?: string;
  /**
   * Tells whether the runner announced a capability in its `hello`.
   *
   * @param capability - The capability.
   * @returns True when announced.
   */
  has(capability: RunnerCapability): boolean;
  /**
   * Sends a message on this connection.
   *
   * @param message - The message.
   * @returns False when the connection is closed or was replaced.
   */
  send(message: ServerMessage): boolean;
}

/**
 * What a module is told about runner connections, for the parts of the
 * protocol the gateway does not interpret itself. Every method is optional.
 */
export interface RunnerLinkListener {
  /**
   * The runner said hello and was welcomed.
   *
   * @param link - Its connection.
   */
  ready?(link: RunnerLink): void;
  /**
   * The connection closed, or was replaced by a newer one.
   *
   * @param link - The connection.
   */
  closed?(link: RunnerLink): void;
  /**
   * A message the gateway hands over (`browser.response`), in arrival order
   * with the runner's other messages.
   *
   * @param link - The connection it arrived on.
   * @param message - The validated message.
   */
  message?(link: RunnerLink, message: RunnerMessage): void;
  /**
   * A binary frame arrived. Handled at once, outside the queue that orders a
   * runner's events: a frame never waits for an ingest, nor delays one.
   *
   * @param link - The connection it arrived on.
   * @param data - The frame's bytes.
   * @returns False when no binary frame is expected on this connection: the
   *   gateway then closes it with a protocol error.
   */
  binary?(link: RunnerLink, data: Uint8Array): boolean;
  /**
   * An HTTP upgrade for a path that is not the runners'. The listener must
   * add its own `error` listener to the socket before it returns true.
   *
   * @param request - The upgrade request.
   * @param socket - The raw socket.
   * @param head - First bytes of the upgraded stream.
   * @returns True when the listener takes the socket; false for a path it does not serve.
   */
  upgrade?(request: IncomingMessage, socket: Duplex, head: Buffer): boolean;
}
