import {
  BROWSER_FRAME_MIN_INTERVAL_MS,
  canSendBrowserFrame,
  encodeBrowserFrame,
  MAX_BROWSER_FRAME_BYTES,
  MAX_BROWSER_TITLE_LENGTH,
  MAX_BROWSER_URL_LENGTH,
  type BrowserViewport,
} from '@app/protocol';
import { errorMessage, type Logger } from '../log.js';
import { secrets } from '../secrets.js';
import { sliceText } from '../session/event-bounds.js';

/** How often a sender looks again at a socket that had no room, in milliseconds. */
const BACKPRESSURE_RETRY_MS = 50;

/**
 * JPEG qualities a stream goes down through when a picture is larger than
 * `MAX_BROWSER_FRAME_BYTES`, the first being the default.
 */
export const FRAME_QUALITIES = [70, 50, 30, 15] as const;

/**
 * Scales of the picture, relative to the viewport, a stream goes down
 * through once the lowest quality is still too large.
 */
export const FRAME_SCALES = [1, 0.75, 0.5, 0.35] as const;

/** Where frames go: the runner's connection to the server. */
export interface FrameSink {
  /**
   * Bytes waiting in the socket's send buffer.
   *
   * @returns The count; `Infinity` when there is no open, welcomed connection.
   */
  bufferedBytes(): number;
  /**
   * Sends one binary frame.
   *
   * @param frame - An encoded browser frame.
   * @returns False when it could not be sent (no connection).
   */
  send(frame: Uint8Array): boolean;
}

/** A picture the browser produced, still as the DevTools protocol carries it. */
export interface CapturedFrame {
  /** The JPEG, base64. Decoded only if the frame is sent. */
  data: string;
  /** When the browser produced it. */
  ts: string;
  /**
   * Called when the sender is done with the picture: it was sent, or dropped
   * (replaced by a newer one, too large, the stream stopped). The browser is
   * told then, and not before, that the frame was consumed. It may be called
   * more than once for a picture that is offered again.
   */
  done?: () => void;
}

/** The page a frame shows, read when the frame is sent. */
export interface FramePage {
  /** Address of the page. */
  url: string;
  /** Title of the page; may be empty. */
  title: string;
  /** Viewport of the page, in CSS pixels. */
  viewport: BrowserViewport;
}

/** What a {@link FrameSender} needs. */
export interface FrameSenderOptions {
  /** Session whose browser the frames show. */
  sessionId: string;
  /** Stream the frames belong to: the `streamId` of its `screencast_start`. */
  streamId: string;
  /** Where frames go. */
  sink: FrameSink;
  /** Returns the page shown now, for a frame's metadata. */
  page: () => FramePage;
  /** Called when a picture was dropped because it is larger than the protocol allows. */
  onOversize: (bytes: number) => void;
  /** Logger bound to the session. */
  log: Logger;
  /** Clock, in milliseconds; `performance.now` by default (injectable for tests). */
  now?: () => number;
}

/**
 * Sends the frames of one stream, the latest only.
 *
 * @remarks
 * The protocol's rule for every hop (`canSendBrowserFrame`): a frame goes out
 * only while the socket has room and not sooner than the minimum interval
 * after the previous one. A frame that may not go out yet is kept, alone, and
 * replaced by the next: this sender never holds two, so a slow link shows
 * fewer pictures and the last picture of a page that stopped changing still
 * arrives. `seq` counts the frames actually sent, from 1.
 *
 * A picture is decoded from base64 only when it is sent: at 60 pictures a
 * second from the browser and 10 sent, the others cost one assignment.
 *
 * Every picture's `done` is called once the sender let go of it, so the only
 * picture a browser may be waiting on is the one that waits here.
 */
export class FrameSender {
  private latest: CapturedFrame | null = null;
  private seq = 0;
  private lastSentAt: number | null = null;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private readonly now: () => number;

  /**
   * Creates the sender of one stream.
   *
   * @param options - Stream identity, sink, page description and callbacks.
   */
  constructor(private readonly options: FrameSenderOptions) {
    this.now = options.now ?? (() => performance.now());
  }

  /** Stream the frames belong to. */
  get streamId(): string {
    return this.options.streamId;
  }

  /** Frames sent so far on this stream. */
  get sent(): number {
    return this.seq;
  }

  /**
   * Hands over the newest picture; it replaces one still waiting.
   *
   * @param frame - The picture.
   */
  offer(frame: CapturedFrame): void {
    if (this.stopped) {
      frame.done?.();
      return;
    }
    const replaced = this.latest;
    this.latest = frame;
    if (replaced !== null && replaced !== frame) replaced.done?.();
    this.pump();
  }

  /**
   * Drops the waiting picture, if any, without ending the stream: the page
   * it shows is gone (its browser closed).
   */
  discard(): void {
    const waiting = this.latest;
    this.latest = null;
    waiting?.done?.();
  }

  /** Ends the stream: drops the waiting picture and sends nothing more. */
  stop(): void {
    this.stopped = true;
    this.discard();
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Sends the waiting picture if the rule allows it now, or looks again later. */
  private pump(): void {
    if (this.stopped || this.latest === null) return;
    const elapsed = this.lastSentAt === null ? Infinity : this.now() - this.lastSentAt;
    if (!canSendBrowserFrame(this.options.sink.bufferedBytes(), elapsed)) {
      if (this.timer !== null) return;
      const wait =
        elapsed < BROWSER_FRAME_MIN_INTERVAL_MS
          ? BROWSER_FRAME_MIN_INTERVAL_MS - elapsed
          : BACKPRESSURE_RETRY_MS;
      this.timer = setTimeout(() => {
        this.timer = null;
        this.pump();
      }, wait);
      this.timer.unref();
      return;
    }
    const frame = this.latest;
    this.latest = null;
    try {
      this.send(frame);
    } finally {
      // Sent or dropped: either way the sender is done with it.
      frame.done?.();
    }
  }

  /**
   * Encodes one picture and sends it, unless it must be dropped.
   *
   * @param frame - The picture.
   */
  private send(frame: CapturedFrame): void {
    const image = Buffer.from(frame.data, 'base64');
    if (image.byteLength === 0) return;
    if (image.byteLength > MAX_BROWSER_FRAME_BYTES) {
      // Never sent larger: dropped, and the stream lowers its quality or size.
      this.options.onOversize(image.byteLength);
      return;
    }
    const page = this.options.page();
    let bytes: Uint8Array;
    try {
      bytes = encodeBrowserFrame(
        {
          sessionId: this.options.sessionId,
          streamId: this.options.streamId,
          seq: this.seq + 1,
          ts: frame.ts,
          format: 'jpeg',
          size: image.byteLength,
          viewport: page.viewport,
          // Redacted before they are cut: a cut secret would not be recognised.
          url: sliceText(secrets.redact(page.url), MAX_BROWSER_URL_LENGTH),
          title: sliceText(secrets.redact(page.title), MAX_BROWSER_TITLE_LENGTH),
        },
        image,
      );
    } catch (error) {
      this.options.log.warn('Dropping a browser frame that cannot be encoded', {
        error: errorMessage(error),
      });
      return;
    }
    if (!this.options.sink.send(bytes)) return;
    this.seq += 1;
    this.lastSentAt = this.now();
  }
}
