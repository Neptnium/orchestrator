/**
 * Limits on the runner frames the server has received and not handled yet
 * (SEC-02): per connection and across every connection of one server.
 */
export interface InboundLimits {
  /** Bytes of frames one connection may have waiting. */
  connectionBytes: number;
  /** Frames one connection may have waiting. */
  connectionFrames: number;
  /** Bytes of frames waiting across all connections. */
  totalBytes: number;
  /** Frames waiting across all connections. */
  totalFrames: number;
}

/** Frames one connection holds: received, and not handled or dropped yet. */
export interface InboundHold {
  /** Bytes of the held frames, as received. */
  bytes: number;
  /** Number of held frames. */
  frames: number;
}

/**
 * Counts the inbound runner frames the server holds, and tells when a
 * connection must stop being read.
 *
 * @remarks
 * A limit is a threshold, not a cap: the frame that reaches it is already in
 * memory and is kept, and the gateway then stops reading. What can still
 * arrive after that is what `ws` had already read from the socket, so a
 * connection holds at most its limit plus about one frame
 * (`MAX_FRAME_BYTES`).
 *
 * A connection that holds nothing may always be read, even when the server
 * holds all it may: a runner with no backlog then still gets its frames
 * handled one at a time (a stop's last events, a handshake), and the server
 * holds at most its limits plus about one frame per connection.
 */
export class InboundBudget {
  private readonly total: InboundHold = { bytes: 0, frames: 0 };

  /**
   * Starts with nothing held.
   *
   * @param limits - The limits; each must be positive.
   */
  constructor(private readonly limits: InboundLimits) {}

  /**
   * Starts a connection's count.
   *
   * @returns An empty hold, to pass to {@link take} and {@link give}.
   */
  open(): InboundHold {
    return { bytes: 0, frames: 0 };
  }

  /**
   * Counts a received frame.
   *
   * @param hold - The receiving connection's hold.
   * @param bytes - Size of the frame as received.
   */
  take(hold: InboundHold, bytes: number): void {
    hold.bytes += bytes;
    hold.frames += 1;
    this.total.bytes += bytes;
    this.total.frames += 1;
  }

  /**
   * Uncounts a frame that was handled or dropped.
   *
   * @param hold - The connection's hold.
   * @param bytes - The size given to {@link take}.
   */
  give(hold: InboundHold, bytes: number): void {
    hold.bytes -= bytes;
    hold.frames -= 1;
    this.total.bytes -= bytes;
    this.total.frames -= 1;
  }

  /**
   * Tells whether the server holds fewer frames, and fewer bytes, than its
   * limits across connections.
   *
   * @returns False when every connection must stop being read.
   */
  totalAllows(): boolean {
    return this.total.bytes < this.limits.totalBytes && this.total.frames < this.limits.totalFrames;
  }

  /**
   * Tells whether a connection may be read: it holds nothing, or less than
   * its limits while the server holds less than its own.
   *
   * @param hold - The connection's hold.
   * @returns True when the connection may be read.
   */
  allows(hold: InboundHold): boolean {
    return (
      hold.frames === 0 ||
      (hold.bytes < this.limits.connectionBytes &&
        hold.frames < this.limits.connectionFrames &&
        this.totalAllows())
    );
  }

  /**
   * Reads the server-wide count.
   *
   * @returns Bytes and frames held across all connections.
   */
  usage(): InboundHold {
    return { ...this.total };
  }
}
