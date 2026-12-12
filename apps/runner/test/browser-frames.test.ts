// FrameSender: the protocol's "latest frame only" rule on the runner's hop.
import { randomUUID } from 'node:crypto';
import {
  BROWSER_FRAME_BACKPRESSURE_BYTES,
  BROWSER_FRAME_MIN_INTERVAL_MS,
  decodeBrowserFrame,
  MAX_BROWSER_FRAME_BYTES,
  MAX_BROWSER_FRAME_RATE,
  MAX_BROWSER_TITLE_LENGTH,
  MAX_BROWSER_URL_LENGTH,
} from '@app/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FrameSender, type CapturedFrame, type FramePage } from '../src/browser/frames.js';
import { secrets } from '../src/secrets.js';
import { testLog } from './helpers.js';

const sessionId = randomUUID();
const streamId = randomUUID();
const page: FramePage = {
  url: 'http://localhost:8080/challenges',
  title: 'Challenges',
  viewport: { width: 1280, height: 800 },
};

/** A picture of `bytes` bytes whose first byte tells it apart. */
function picture(marker: number, bytes = 64): CapturedFrame {
  const image = Buffer.alloc(bytes, 0);
  image[0] = marker;
  return { data: image.toString('base64'), ts: '2026-12-12T10:02:02.000Z' };
}

function setup(overrides: { page?: () => FramePage } = {}) {
  const sent: Uint8Array[] = [];
  const state = { buffered: 0, connected: true, oversize: [] as number[] };
  const sender = new FrameSender({
    sessionId,
    streamId,
    sink: {
      bufferedBytes: () => (state.connected ? state.buffered : Infinity),
      send: (frame) => {
        if (!state.connected) return false;
        sent.push(frame);
        return true;
      },
    },
    page: overrides.page ?? (() => page),
    onOversize: (bytes) => state.oversize.push(bytes),
    log: testLog,
    now: () => Date.now(),
  });
  const markers = (): number[] => sent.map((frame) => decodeBrowserFrame(frame).image[0] ?? -1);
  const seqs = (): number[] => sent.map((frame) => decodeBrowserFrame(frame).meta.seq);
  return { sender, sent, state, markers, seqs };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('FrameSender', () => {
  it('sends a frame the server can decode: header, metadata and picture round trip', () => {
    const { sender, sent } = setup();
    const frame = picture(7, 300);
    sender.offer(frame);
    expect(sent).toHaveLength(1);
    const decoded = decodeBrowserFrame(sent[0]!);
    expect(decoded.meta).toEqual({
      sessionId,
      streamId,
      seq: 1,
      ts: frame.ts,
      format: 'jpeg',
      size: 300,
      viewport: { width: 1280, height: 800 },
      url: page.url,
      title: page.title,
    });
    expect(Buffer.from(decoded.image).equals(Buffer.from(frame.data, 'base64'))).toBe(true);
    expect(sender.sent).toBe(1);
  });

  it('never sends more often than the protocol allows, and keeps only the latest picture', () => {
    const { sender, markers, seqs } = setup();
    sender.offer(picture(1));
    // Three pictures within the minimum interval: only the last may follow.
    sender.offer(picture(2));
    sender.offer(picture(3));
    sender.offer(picture(4));
    expect(markers()).toEqual([1]);
    vi.advanceTimersByTime(BROWSER_FRAME_MIN_INTERVAL_MS - 1);
    expect(markers()).toEqual([1]);
    vi.advanceTimersByTime(1);
    expect(markers()).toEqual([1, 4]);
    // seq counts frames sent: no gap on the runner's side.
    expect(seqs()).toEqual([1, 2]);
  });

  it('stays at or under the maximum rate over a second of 60 pictures a second', () => {
    const { sender, sent } = setup();
    for (let ms = 0; ms < 1000; ms += 1000 / 60) {
      sender.offer(picture(1));
      vi.advanceTimersByTime(1000 / 60);
    }
    expect(sent.length).toBeGreaterThanOrEqual(MAX_BROWSER_FRAME_RATE - 1);
    expect(sent.length).toBeLessThanOrEqual(MAX_BROWSER_FRAME_RATE + 1);
  });

  it('drops frames while the socket is full, then sends the latest one, not a queue', () => {
    const { sender, state, markers } = setup();
    state.buffered = BROWSER_FRAME_BACKPRESSURE_BYTES + 1;
    for (let marker = 1; marker <= 20; marker++) {
      sender.offer(picture(marker));
      vi.advanceTimersByTime(BROWSER_FRAME_MIN_INTERVAL_MS);
    }
    expect(markers()).toEqual([]);
    // At the threshold exactly a frame may go (the protocol's `<=`).
    state.buffered = BROWSER_FRAME_BACKPRESSURE_BYTES;
    vi.advanceTimersByTime(BROWSER_FRAME_MIN_INTERVAL_MS);
    expect(markers()).toEqual([20]);
    vi.advanceTimersByTime(10 * BROWSER_FRAME_MIN_INTERVAL_MS);
    expect(markers()).toEqual([20]);
  });

  it('delivers the last picture of a page that stopped changing', () => {
    const { sender, markers } = setup();
    sender.offer(picture(1));
    vi.advanceTimersByTime(10);
    sender.offer(picture(2));
    // Nothing else is offered: the held picture goes out by itself.
    vi.advanceTimersByTime(BROWSER_FRAME_MIN_INTERVAL_MS);
    expect(markers()).toEqual([1, 2]);
  });

  it('never sends a picture larger than the protocol allows', () => {
    const { sender, sent, state } = setup();
    sender.offer(picture(1, MAX_BROWSER_FRAME_BYTES + 1));
    expect(sent).toHaveLength(0);
    expect(state.oversize).toEqual([MAX_BROWSER_FRAME_BYTES + 1]);
    vi.advanceTimersByTime(BROWSER_FRAME_MIN_INTERVAL_MS);
    // The largest allowed picture goes, and does not count as a second frame of the interval.
    sender.offer(picture(2, MAX_BROWSER_FRAME_BYTES));
    expect(sent).toHaveLength(1);
    expect(decodeBrowserFrame(sent[0]!).meta).toMatchObject({
      seq: 1,
      size: MAX_BROWSER_FRAME_BYTES,
    });
  });

  it('does not consume a seq for a frame that could not be sent', () => {
    const { sender, state, seqs } = setup();
    state.connected = false;
    sender.offer(picture(1));
    vi.advanceTimersByTime(1000);
    expect(seqs()).toEqual([]);
    state.connected = true;
    sender.offer(picture(2));
    vi.advanceTimersByTime(1000);
    expect(seqs()).toEqual([1]);
  });

  it('sends nothing after it is stopped, not even the picture it held', () => {
    const { sender, sent } = setup();
    sender.offer(picture(1));
    sender.offer(picture(2));
    sender.stop();
    vi.advanceTimersByTime(1000);
    sender.offer(picture(3));
    expect(sent).toHaveLength(1);
  });

  it('is done with a picture when it was sent or dropped, and not before', () => {
    const { sender, state, markers } = setup();
    const done: number[] = [];
    const tracked = (marker: number, bytes = 64): CapturedFrame => ({
      ...picture(marker, bytes),
      done: () => done.push(marker),
    });
    // Sent at once.
    sender.offer(tracked(1));
    expect(done).toEqual([1]);
    // Waits for its turn: not done while it waits.
    sender.offer(tracked(2));
    expect(done).toEqual([1]);
    // Replaced by a newer picture: dropped, so done.
    sender.offer(tracked(3));
    expect(done).toEqual([1, 2]);
    vi.advanceTimersByTime(BROWSER_FRAME_MIN_INTERVAL_MS);
    expect(done).toEqual([1, 2, 3]);
    expect(markers()).toEqual([1, 3]);
    // Too large: dropped, so done.
    vi.advanceTimersByTime(BROWSER_FRAME_MIN_INTERVAL_MS);
    sender.offer(tracked(4, MAX_BROWSER_FRAME_BYTES + 1));
    expect(done).toEqual([1, 2, 3, 4]);
    // A stalled link: however long, exactly one picture is held, the latest.
    state.buffered = BROWSER_FRAME_BACKPRESSURE_BYTES + 1;
    for (let marker = 5; marker <= 9; marker++) {
      sender.offer(tracked(marker));
      vi.advanceTimersByTime(BROWSER_FRAME_MIN_INTERVAL_MS);
    }
    expect(done).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    // The stream stops: the picture that waited is dropped, and so is one offered later.
    sender.stop();
    expect(done).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    sender.offer(tracked(10));
    expect(done).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(markers()).toEqual([1, 3]);
  });

  it('drops the picture that waits when its browser closes, and stays usable', () => {
    const { sender, markers } = setup();
    const done: number[] = [];
    sender.offer(picture(1));
    sender.offer({ ...picture(2), done: () => done.push(2) });
    sender.discard();
    expect(done).toEqual([2]);
    vi.advanceTimersByTime(1000);
    expect(markers()).toEqual([1]);
    sender.offer(picture(3));
    expect(markers()).toEqual([1, 3]);
  });

  it('replaces known secrets in the address and the title, then cuts them to their limits', () => {
    const secret = `frame-secret-${randomUUID()}`;
    secrets.add(secret);
    const { sender, sent } = setup({
      page: () => ({
        url: `http://localhost/?token=${secret}&pad=${'a'.repeat(MAX_BROWSER_URL_LENGTH)}`,
        title: `${'t'.repeat(MAX_BROWSER_TITLE_LENGTH - 4)}${secret}`,
        viewport: page.viewport,
      }),
    });
    sender.offer(picture(1));
    const { meta } = decodeBrowserFrame(sent[0]!);
    expect(meta.url.startsWith('http://localhost/?token=[redacted]&pad=')).toBe(true);
    expect(meta.url).toHaveLength(MAX_BROWSER_URL_LENGTH);
    expect(meta.title).toHaveLength(MAX_BROWSER_TITLE_LENGTH);
    expect(JSON.stringify(meta)).not.toContain(secret);
  });
});
