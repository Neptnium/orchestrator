// @vitest-environment jsdom
import type { SessionDetail, SessionEvent } from '@app/protocol';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '../../test/dom';
import { makeEvent } from '../../test/fixtures';
import { sessionDetail, workerBySlug } from '../../test/fixtures/v2';
import { subscribeSessionFrame } from './session-frame-signal';
import { useSessionStream, type SessionStreamOptions } from './use-session-stream';

/** An `EventSource` the test drives by hand. */
class ControlledSource extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static opened: ControlledSource[] = [];
  readyState = ControlledSource.CONNECTING;

  constructor(readonly url: string) {
    super();
    ControlledSource.opened.push(this);
  }

  open(): void {
    this.readyState = ControlledSource.OPEN;
    this.dispatchEvent(new Event('open'));
  }

  send(event: SessionEvent): void {
    this.dispatchEvent(new MessageEvent('session-event', { data: JSON.stringify(event) }));
  }

  status(detail: SessionDetail): void {
    this.dispatchEvent(new MessageEvent('status', { data: JSON.stringify(detail) }));
  }

  fail(closed: boolean): void {
    if (closed) this.readyState = ControlledSource.CLOSED;
    this.dispatchEvent(new Event('error'));
  }

  close(): void {
    this.readyState = ControlledSource.CLOSED;
  }
}

/** Renders the hook's state as data attributes. */
function Probe({ options }: { options: SessionStreamOptions }) {
  const stream = useSessionStream('session-1', options);
  return (
    <p data-state={stream.state} data-seqs={stream.events.map((event) => event.seq).join(',')} />
  );
}

/** The probe's element. */
function probe(): HTMLElement {
  return document.querySelector('p')!;
}

/** Advances fake time inside act. */
function advance(ms: number): void {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  ControlledSource.opened = [];
  vi.stubGlobal('EventSource', ControlledSource);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('useSessionStream', () => {
  it('merges events by seq, reports status frames and resumes after the last seq', () => {
    const options = {
      url: (after: number) => `/stream?after=${after}`,
      onStatus: vi.fn(),
      onEnded: vi.fn(),
      onClosed: vi.fn(),
    };
    render(<Probe options={options} />);
    expect(probe().dataset.state).toBe('connecting');
    const first = ControlledSource.opened[0]!;
    expect(first.url).toBe('/stream?after=0');

    act(() => {
      first.open();
      first.send(makeEvent(2, 'turn.started', { turnId: 't-1' }));
      first.send(
        makeEvent(1, 'user.message', {
          commandId: '00000004-0000-4000-8000-000000000001',
          text: 'Go',
        }),
      );
      first.send(makeEvent(2, 'turn.started', { turnId: 't-1' }));
      first.status(sessionDetail(workerBySlug('elf-run')));
    });
    advance(50);
    expect(probe().dataset.state).toBe('live');
    expect(probe().dataset.seqs).toBe('1,2');
    expect(options.onStatus).toHaveBeenCalledWith(sessionDetail(workerBySlug('elf-run')));

    // A network error the browser retries by itself: no new stream.
    act(() => {
      first.fail(false);
    });
    expect(probe().dataset.state).toBe('reconnecting');
    expect(options.onClosed).not.toHaveBeenCalled();

    // The browser gave up: re-check the login, then a new stream after 3 s, from seq 2.
    act(() => {
      first.fail(true);
    });
    expect(options.onClosed).toHaveBeenCalledTimes(1);
    advance(2999);
    expect(ControlledSource.opened).toHaveLength(1);
    advance(1);
    expect(ControlledSource.opened[1]?.url).toBe('/stream?after=2');
  });

  it('closes the stream after the terminal event', () => {
    const options = {
      url: () => '/stream',
      onStatus: vi.fn(),
      onEnded: vi.fn(),
      onClosed: vi.fn(),
    };
    render(<Probe options={options} />);
    const source = ControlledSource.opened[0]!;
    act(() => {
      source.open();
      source.send(makeEvent(1, 'session.stopped', { reason: 'user' }));
    });
    advance(50);
    expect(probe().dataset.state).toBe('ended');
    expect(probe().dataset.seqs).toBe('1');
    expect(options.onEnded).toHaveBeenCalledTimes(1);
    expect(source.readyState).toBe(ControlledSource.CLOSED);
    act(() => {
      source.fail(true);
    });
    advance(5000);
    expect(ControlledSource.opened).toHaveLength(1);
  });

  it('hands pull-request and reviews frames to their subscribers, and forgets them on close', () => {
    const options = {
      url: () => '/stream',
      onStatus: vi.fn(),
      onEnded: vi.fn(),
      onClosed: vi.fn(),
    };
    const early = vi.fn();
    const stop = subscribeSessionFrame('session-1', 'reviews', early);
    render(<Probe options={options} />);
    const source = ControlledSource.opened[0]!;
    const reviews = { reviewer: { driver: 'codex', model: null, effort: null }, runs: [] };
    act(() => {
      source.open();
      source.dispatchEvent(new MessageEvent('reviews', { data: JSON.stringify(reviews) }));
      source.dispatchEvent(new MessageEvent('pull-request', { data: 'null' }));
      source.dispatchEvent(new MessageEvent('reviews', { data: '{not json' }));
    });
    expect(early).toHaveBeenCalledTimes(1);
    expect(early).toHaveBeenCalledWith(reviews);

    // A view mounted later starts from the last frame of each kind.
    const late = vi.fn();
    const lateStop = subscribeSessionFrame('session-1', 'pull-request', late);
    expect(late).toHaveBeenCalledWith(null);

    cleanup();
    const after = vi.fn();
    const afterStop = subscribeSessionFrame('session-1', 'reviews', after);
    expect(after).not.toHaveBeenCalled();
    stop();
    lateStop();
    afterStop();
  });
});
