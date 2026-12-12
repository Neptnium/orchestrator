// @vitest-environment jsdom
import { act, useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { button, cleanup, click, render } from '../../../../test/dom';
import { useStickToBottom } from '../../../lib/use-stick-to-bottom';
import { JumpToLatest } from './JumpToLatest';

/** Scroll metrics of the scroller (jsdom does no layout). */
const layout = { scrollHeight: 1000, clientHeight: 400, scrollTop: 0 };

/** Property descriptors replaced on `HTMLElement.prototype` during the tests. */
const NAMES = ['scrollHeight', 'clientHeight', 'scrollTop'] as const;
const saved = new Map<string, PropertyDescriptor | undefined>();

beforeEach(() => {
  Object.assign(layout, { scrollHeight: 1000, clientHeight: 400, scrollTop: 0 });
  for (const name of NAMES) {
    saved.set(name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name));
    Object.defineProperty(HTMLElement.prototype, name, {
      configurable: true,
      get: () => layout[name],
      set: (value: number) => {
        layout[name] = value;
      },
    });
  }
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  for (const name of NAMES) {
    const descriptor = saved.get(name);
    if (descriptor === undefined) Reflect.deleteProperty(HTMLElement.prototype, name);
    else Object.defineProperty(HTMLElement.prototype, name, descriptor);
  }
});

/**
 * The chat's scroller and the button, as the session page wires them.
 *
 * @param props - What changes when content arrives, and when the layout changes.
 * @returns The harness.
 */
function Chat({ content, layout = 0 }: { content: number; layout?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const { unseen, jumpToLatest } = useStickToBottom(ref, content, layout);
  return (
    <div>
      <div ref={ref} tabIndex={-1} data-scroller="">
        content {content}
      </div>
      <div className="relative">{unseen && <JumpToLatest onJump={jumpToLatest} />}</div>
    </div>
  );
}

/** Scrolls the scroller (jsdom fires no scroll event by itself). */
function scrollTo(top: number): void {
  const scroller = document.querySelector('[data-scroller]')!;
  act(() => {
    layout.scrollTop = top;
    scroller.dispatchEvent(new Event('scroll'));
  });
}

/** Whether the button is shown. */
function jumpShown(): boolean {
  return document.querySelector('button[aria-label="Jump to latest"]') !== null;
}

describe('jump to latest', () => {
  it('follows a scroller resize while at the bottom and respects an earlier reading position', () => {
    let resize = (): void => undefined;
    const observe = vi.fn();
    const disconnect = vi.fn();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          resize = callback;
        }
        observe = observe;
        disconnect = disconnect;
      },
    );

    render(<Chat content={1} />);
    // The browser clamps the first scrollTop to the old bottom.
    scrollTo(600);
    layout.clientHeight = 180;
    act(resize);
    expect(layout.scrollTop).toBe(1000);
    expect(jumpShown()).toBe(false);
    expect(observe).toHaveBeenCalledWith(document.querySelector('[data-scroller]'));

    scrollTo(100);
    layout.clientHeight = 400;
    act(resize);
    expect(layout.scrollTop).toBe(100);
    expect(jumpShown()).toBe(false);
    cleanup();
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it('sticks to the bottom while the user is there', () => {
    const { rerender } = render(<Chat content={1} />);
    expect(layout.scrollTop).toBe(1000);
    layout.scrollHeight = 1200;
    rerender(<Chat content={2} />);
    expect(layout.scrollTop).toBe(1200);
    expect(jumpShown()).toBe(false);
  });

  it('appears when content arrives while the user reads above, and jumps back', () => {
    const { rerender } = render(<Chat content={1} />);
    scrollTo(100);
    // Scrolling up alone shows nothing: no new content yet.
    expect(jumpShown()).toBe(false);

    layout.scrollHeight = 1400;
    rerender(<Chat content={2} />);
    expect(layout.scrollTop).toBe(100);
    expect(jumpShown()).toBe(true);

    click(button('Jump to latest'));
    expect(layout.scrollTop).toBe(1400);
    // The button goes away: focus moves to the chat, not to the page.
    expect(document.activeElement).toBe(document.querySelector('[data-scroller]'));
    scrollTo(1400);
    expect(jumpShown()).toBe(false);

    // Back at the bottom, new content is followed again.
    layout.scrollHeight = 1600;
    rerender(<Chat content={3} />);
    expect(layout.scrollTop).toBe(1600);
    expect(jumpShown()).toBe(false);
  });

  it('follows a layout change at the bottom, and shows nothing for it while reading above', () => {
    const { rerender } = render(<Chat content={1} />);
    layout.scrollHeight = 1100;
    rerender(<Chat content={1} layout={1} />);
    expect(layout.scrollTop).toBe(1100);

    scrollTo(100);
    layout.scrollHeight = 1200;
    rerender(<Chat content={1} layout={2} />);
    expect(layout.scrollTop).toBe(100);
    // Only the strip above the composer changed, not the conversation.
    expect(jumpShown()).toBe(false);
    rerender(<Chat content={2} layout={2} />);
    expect(jumpShown()).toBe(true);
  });

  it('hides when the user scrolls back down by themselves', () => {
    const { rerender } = render(<Chat content={1} />);
    scrollTo(0);
    rerender(<Chat content={2} />);
    expect(jumpShown()).toBe(true);
    scrollTo(layout.scrollHeight - layout.clientHeight - 50);
    expect(jumpShown()).toBe(false);
  });
});
