import { BROWSER_FRAME_MIN_INTERVAL_MS, MAX_BROWSER_FRAME_RATE } from '@app/protocol';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RELAY_BYTES_PER_SECOND,
  DEFAULT_RELAY_FRAMES_PER_SECOND,
  FrameRateLimiter,
  LARGEST_BROWSER_FRAME_BYTES,
} from './frame-rate-limiter.js';

const defaults = {
  framesPerSecond: DEFAULT_RELAY_FRAMES_PER_SECOND,
  bytesPerSecond: DEFAULT_RELAY_BYTES_PER_SECOND,
};

describe('FrameRateLimiter', () => {
  it("passes a runner's fastest stream untouched with the defaults, bunched arrivals included", () => {
    const limiter = new FrameRateLimiter(defaults, 0);
    let sent = 0;
    // A minute of the largest frames at the runner's rate, arriving in bursts
    // of five every half second.
    for (let burst = 0; burst < 120; burst++) {
      for (let index = 0; index < 5; index++) {
        expect(limiter.admit(LARGEST_BROWSER_FRAME_BYTES, burst * 500)).toBe(true);
        sent++;
      }
    }
    // Then the network holds a second of them back and delivers them at once.
    for (let index = 0; index < MAX_BROWSER_FRAME_RATE; index++) {
      expect(limiter.admit(LARGEST_BROWSER_FRAME_BYTES, 61_000)).toBe(true);
      sent++;
    }
    // And the stream goes on at its steady pace.
    for (let at = 61_000; at < 120_000; at += BROWSER_FRAME_MIN_INTERVAL_MS) {
      expect(limiter.admit(LARGEST_BROWSER_FRAME_BYTES, at)).toBe(true);
      sent++;
    }
    expect(sent).toBeGreaterThan(1000);
    expect(limiter.takeDropped()).toBeNull();
  });

  it('drops a flood above the frame rate and lets at most the cap through', () => {
    const limiter = new FrameRateLimiter({ framesPerSecond: 20, bytesPerSecond: 1024 ** 3 }, 0);
    let passed = 0;
    for (let index = 0; index < 1000; index++) if (limiter.admit(100, 0)) passed++;
    // One second's worth at once, not one more.
    expect(passed).toBe(20);
    expect(limiter.takeDropped()).toEqual({ frames: 980, bytes: 98_000 });

    // A frame every millisecond for three seconds: the cap each second.
    const perSecond = [0, 0, 0];
    for (let at = 1; at <= 3000; at++) {
      if (limiter.admit(100, at)) perSecond[Math.min(2, Math.floor((at - 1) / 1000))]! += 1;
    }
    for (const count of perSecond) {
      expect(count).toBeGreaterThanOrEqual(19);
      expect(count).toBeLessThanOrEqual(21);
    }
    // Over the whole window, at most `limit × (1 + t)`.
    expect(passed + perSecond.reduce((sum, count) => sum + count, 0)).toBeLessThanOrEqual(20 * 4);
    expect(limiter.takeDropped()?.frames).toBe(3000 - perSecond.reduce((a, b) => a + b, 0));
  });

  it('drops a flood above the byte rate, even below the frame rate', () => {
    const kib = 1024;
    const limiter = new FrameRateLimiter({ framesPerSecond: 100, bytesPerSecond: 1024 * kib }, 0);
    expect([0, 1, 2, 3].map(() => limiter.admit(300 * kib, 0))).toEqual([true, true, true, false]);
    // 124 KiB left, plus 0.3 s of 1 MiB: room for one more 300 KiB frame, not two.
    expect(limiter.admit(300 * kib, 300)).toBe(true);
    expect(limiter.admit(300 * kib, 300)).toBe(false);
    // A small frame still fits in what is left.
    expect(limiter.admit(100 * kib, 300)).toBe(true);
    expect(limiter.takeDropped()).toEqual({ frames: 2, bytes: 600 * kib });
  });

  it('takes nothing for a dropped frame, and refills no more than one second', () => {
    const limiter = new FrameRateLimiter({ framesPerSecond: 2, bytesPerSecond: 1000 }, 0);
    expect(limiter.admit(10, 0)).toBe(true);
    expect(limiter.admit(10, 0)).toBe(true);
    expect(limiter.admit(10, 0)).toBe(false);
    expect(limiter.admit(10, 499)).toBe(false);
    // Half a second earns one frame: the drops before did not cost one.
    expect(limiter.admit(10, 500)).toBe(true);
    expect(limiter.admit(10, 500)).toBe(false);
    // A long silence refills one second's worth, not more.
    const after = [0, 1, 2].map(() => limiter.admit(10, 60_000));
    expect(after).toEqual([true, true, false]);
  });

  it('counts dropped frames until they are read, then starts again', () => {
    const limiter = new FrameRateLimiter({ framesPerSecond: 1, bytesPerSecond: 1000 }, 0);
    expect(limiter.takeDropped()).toBeNull();
    limiter.admit(10, 0);
    limiter.admit(20, 0);
    limiter.admit(30, 0);
    expect(limiter.takeDropped()).toEqual({ frames: 2, bytes: 50 });
    expect(limiter.takeDropped()).toBeNull();
    limiter.admit(40, 0);
    expect(limiter.takeDropped()).toEqual({ frames: 1, bytes: 40 });
  });

  it('adds nothing for a time earlier than the previous one', () => {
    const limiter = new FrameRateLimiter({ framesPerSecond: 1, bytesPerSecond: 1000 }, 10_000);
    expect(limiter.admit(10, 10_000)).toBe(true);
    expect(limiter.admit(10, 5000)).toBe(false);
    expect(limiter.admit(10, 10_500)).toBe(false);
    expect(limiter.admit(10, 11_000)).toBe(true);
  });
});
