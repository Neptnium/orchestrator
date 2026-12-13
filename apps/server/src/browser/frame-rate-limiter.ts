import {
  BROWSER_FRAME_PREFIX_BYTES,
  MAX_BROWSER_FRAME_BYTES,
  MAX_BROWSER_FRAME_META_BYTES,
  MAX_BROWSER_FRAME_RATE,
} from '@app/protocol';

/**
 * Largest valid browser frame on the wire: prefix, largest metadata and
 * largest picture. The byte cap may not be lower, or such a frame could
 * never pass.
 */
export const LARGEST_BROWSER_FRAME_BYTES =
  BROWSER_FRAME_PREFIX_BYTES + MAX_BROWSER_FRAME_META_BYTES + MAX_BROWSER_FRAME_BYTES;

/**
 * Default of `ORCH_BROWSER_RELAY_MAX_FRAMES_PER_SECOND`: twice the rate a
 * runner sends at ({@link MAX_BROWSER_FRAME_RATE}), so frames that arrive
 * bunched by the network still pass.
 */
export const DEFAULT_RELAY_FRAMES_PER_SECOND = 2 * MAX_BROWSER_FRAME_RATE;

/**
 * Default of `ORCH_BROWSER_RELAY_MAX_BYTES_PER_SECOND` (8 MiB): above a
 * runner's fastest stream, {@link MAX_BROWSER_FRAME_RATE} frames of
 * {@link LARGEST_BROWSER_FRAME_BYTES} a second (about 5.2 MiB).
 */
export const DEFAULT_RELAY_BYTES_PER_SECOND = 8 * 1024 ** 2;

/** Most frames, and bytes of frames, the server relays per second for one browser stream. */
export interface FrameRateLimits {
  /** Frames per second; also the most frames let through at once. */
  framesPerSecond: number;
  /** Bytes per second, as received; also the most bytes let through at once. */
  bytesPerSecond: number;
}

/** Frames a {@link FrameRateLimiter} dropped since they were last read. */
export interface DroppedFrames {
  /** Number of frames. */
  frames: number;
  /** Their bytes, as received. */
  bytes: number;
}

/**
 * Caps the rate of one browser stream's frames on the server, so that a
 * misbehaving or compromised runner cannot make it relay an unbounded
 * stream to the viewers.
 *
 * @remarks
 * Two token buckets, one of frames and one of bytes, refilled continuously
 * at the limits, each holding at most one second of them. A frame passes
 * when both hold enough for it, and is then taken from both; otherwise it
 * is dropped, taken from neither, and counted. Nothing is queued: a frame
 * that does not pass now is gone, as at every hop of the stream.
 *
 * A stream that stays under the limits never loses a frame, bursts of up
 * to one second's worth included. Over any window of `t` seconds at most
 * `limit × (1 + t)` frames, and bytes, pass.
 *
 * Time is passed in by the caller, in milliseconds of a monotonic clock
 * (`performance.now()`); a time earlier than the previous one adds nothing.
 */
export class FrameRateLimiter {
  /** Frames that may pass now. */
  private frames: number;
  /** Bytes that may pass now. */
  private bytes: number;
  /** When the buckets were last refilled. */
  private refilledAt: number;
  private droppedFrames = 0;
  private droppedBytes = 0;

  /**
   * Starts with both buckets full: the first second's frames pass at once.
   *
   * @param limits - The limits; each must be positive, and the bytes at
   *   least the largest frame that should ever pass.
   * @param now - The current time, in milliseconds.
   */
  constructor(
    private readonly limits: FrameRateLimits,
    now: number,
  ) {
    this.frames = limits.framesPerSecond;
    this.bytes = limits.bytesPerSecond;
    this.refilledAt = now;
  }

  /**
   * Tells whether a frame may be relayed, and takes it from the buckets when
   * it may.
   *
   * @param bytes - The frame's size, as received.
   * @param now - The current time, in milliseconds.
   * @returns True when the frame passes; false when it must be dropped.
   */
  admit(bytes: number, now: number): boolean {
    this.refill(now);
    if (this.frames >= 1 && this.bytes >= bytes) {
      this.frames -= 1;
      this.bytes -= bytes;
      return true;
    }
    this.droppedFrames += 1;
    this.droppedBytes += bytes;
    return false;
  }

  /**
   * Reads the frames dropped since the last call, and starts counting again.
   *
   * @returns What was dropped, or null when nothing was.
   */
  takeDropped(): DroppedFrames | null {
    if (this.droppedFrames === 0) return null;
    const dropped = { frames: this.droppedFrames, bytes: this.droppedBytes };
    this.droppedFrames = 0;
    this.droppedBytes = 0;
    return dropped;
  }

  /**
   * Adds what the time elapsed since the last refill earned, up to one
   * second of each limit.
   *
   * @param now - The current time, in milliseconds.
   */
  private refill(now: number): void {
    const seconds = (now - this.refilledAt) / 1000;
    if (seconds <= 0) return;
    this.refilledAt = now;
    const { framesPerSecond, bytesPerSecond } = this.limits;
    this.frames = Math.min(framesPerSecond, this.frames + seconds * framesPerSecond);
    this.bytes = Math.min(bytesPerSecond, this.bytes + seconds * bytesPerSecond);
  }
}
