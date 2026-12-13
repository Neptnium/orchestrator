import { PREVIEW_IDLE_MS, type PreviewAbortReason, type PreviewSignal } from './preview.js';

/** The local side of a preview transport. */
export interface PreviewFlowOptions {
  /** Unique id of the stream, assigned by the server holding the runner. */
  id: string;
  /** Sends a frame on the connection that opened the stream. */
  send(message: PreviewSignal): boolean;
  /** Writes one chunk, calling done only when the local sink has accepted it. */
  write(data: string, done: (error?: Error | null) => void): void;
  /** Ends the local sink normally. */
  end(): void;
  /** Releases resources, with an error reason for an interrupted stream. */
  close(reason?: PreviewAbortReason): void;
}

/** One chunk of credit in each direction and an idle deadline for a preview. */
export class PreviewFlow {
  private timer: ReturnType<typeof setTimeout>;
  private pending: ((ok: boolean) => void) | null = null;
  private writing = false;
  private inputEnded = false;
  private outputEnded = false;
  private closed = false;

  /** Starts an idle deadline, even before the peer answers.
   * @param options - The local source, sink and transport.
   * @param idleMs - Time the flow can go without progress.
   */
  constructor(
    private readonly options: PreviewFlowOptions,
    private readonly idleMs = PREVIEW_IDLE_MS,
  ) {
    this.timer = this.deadline();
  }

  /** Restarts the idle deadline after progress such as response headers. */
  touch(): void {
    if (this.closed) return;
    clearTimeout(this.timer);
    this.timer = this.deadline();
  }

  /** Sends one chunk and waits for credit before the caller reads more.
   * @param data - One bounded base64 chunk.
   * @returns False if the caller should stop reading.
   */
  sendData(data: string): Promise<boolean> {
    if (this.closed || this.outputEnded) return Promise.resolve(false);
    if (this.pending !== null) {
      this.abort('invalid');
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      this.pending = resolve;
      this.touch();
      if (!this.options.send({ type: 'preview.data', streamId: this.options.id, data })) {
        this.abort('unavailable', false);
      }
    });
  }

  /** Finishes sending normally after the last chunk was acknowledged. */
  finish(): void {
    if (this.closed || this.outputEnded) return;
    this.outputEnded = true;
    if (!this.options.send({ type: 'preview.end', streamId: this.options.id })) {
      this.abort('unavailable', false);
      return;
    }
    this.touch();
    this.maybeClose();
  }

  /** Handles a transport signal on this stream.
   * @param message - The received message from the stream's peer.
   */
  receive(message: PreviewSignal): void {
    if (this.closed) return;
    switch (message.type) {
      case 'preview.ack': {
        if (this.pending === null) {
          this.abort('invalid');
          return;
        }
        const release = this.pending;
        this.pending = null;
        this.touch();
        release(true);
        return;
      }
      case 'preview.data':
        if (this.writing || this.inputEnded) {
          this.abort('invalid');
          return;
        }
        this.writing = true;
        this.touch();
        this.options.write(message.data, (error) => {
          if (this.closed) return;
          if (error) {
            this.abort('closed');
            return;
          }
          this.writing = false;
          this.touch();
          if (!this.options.send({ type: 'preview.ack', streamId: this.options.id })) {
            this.abort('unavailable', false);
          }
        });
        return;
      case 'preview.end':
        if (this.inputEnded || this.writing) {
          this.abort('invalid');
          return;
        }
        this.inputEnded = true;
        this.touch();
        this.options.end();
        this.maybeClose();
        return;
      case 'preview.abort':
        this.abort(message.reason, false);
    }
  }

  /** Closes the stream and releases any blocked writer.
   * @param reason - Why the stream ended.
   * @param notify - Whether to tell the peer.
   */
  abort(reason: PreviewAbortReason, notify = true): void {
    if (this.closed) return;
    if (notify) this.options.send({ type: 'preview.abort', streamId: this.options.id, reason });
    this.close(reason);
  }

  private deadline(): ReturnType<typeof setTimeout> {
    return setTimeout(() => {
      this.abort('timeout');
    }, this.idleMs);
  }

  private maybeClose(): void {
    if (this.inputEnded && this.outputEnded) this.close();
  }

  private close(reason?: PreviewAbortReason): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.pending?.(false);
    this.pending = null;
    this.options.close(reason);
  }
}
