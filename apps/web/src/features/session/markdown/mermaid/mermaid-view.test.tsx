// @vitest-environment jsdom
import { DIAGRAM_FRAME_PATH } from '@app/protocol';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '../../../../../test/dom';
import MermaidView, {
  DIAGRAM_TIMEOUT_MS,
  DIAGRAM_TOKENS,
  diagramAnswer,
  diagramColors,
} from './MermaidView';

const DIAGRAM = 'flowchart LR\n  A --> B';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** Draws the view and gives the handles a test needs. */
function draw(source = DIAGRAM) {
  const onState = vi.fn();
  const { container, rerender } = render(<MermaidView source={source} onState={onState} />);
  const frame = container.querySelector('iframe');
  if (frame?.contentWindow == null) throw new Error('no frame');
  const posted = vi.spyOn(frame.contentWindow, 'postMessage').mockImplementation(() => undefined);
  const load = (): void => {
    act(() => {
      frame.dispatchEvent(new Event('load'));
    });
    act(() => {
      vi.advanceTimersByTime(200);
    });
  };
  const answer = (data: unknown, from: { source?: Window | null; origin?: string } = {}): void => {
    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data,
          origin: from.origin ?? 'null',
          source: from.source === undefined ? frame.contentWindow : from.source,
        }),
      );
    });
  };
  return { container, frame, onState, posted, load, answer, rerender };
}

describe('Mermaid view: the diagram frame', () => {
  it('is a sandboxed page of the application, given the diagram as a message and nothing in its address', () => {
    const { frame, posted, load } = draw();
    expect(frame.getAttribute('src')).toBe(DIAGRAM_FRAME_PATH);
    // Scripts, and nothing else: no same origin, no top navigation, no popup, no form.
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(frame.hasAttribute('srcdoc')).toBe(false);
    // No room before the diagram is drawn.
    expect(frame.style.height).toBe('0px');
    expect(posted).not.toHaveBeenCalled();

    load();
    expect(posted).toHaveBeenCalledTimes(1);
    const [message, target] = posted.mock.calls[0] ?? [];
    expect(message).toMatchObject({ type: 'render', id: 1, text: DIAGRAM, dark: true });
    expect(new URL((message as { script: string }).script).origin).toBe(window.location.origin);
    expect(target).toBe('*');
  });

  it('shows the diagram at the size the frame says', () => {
    const { frame, onState, load, answer } = draw();
    load();
    answer({ type: 'size', id: 1, width: 480, height: 120 });
    expect(onState).toHaveBeenCalledWith('ready');
    expect(frame.style.maxWidth).toBe('480px');
    expect(frame.style.aspectRatio).toBe('480 / 120');
    expect(frame.style.height).toBe('');
  });

  it('ignores a message that is not this frame answering the request in progress', () => {
    const { onState, load, answer } = draw();
    load();
    const other = document.createElement('iframe');
    document.body.append(other);
    // Another window, the page itself, or the frame with a real origin.
    answer({ type: 'size', id: 1, width: 480, height: 120 }, { source: other.contentWindow });
    answer({ type: 'size', id: 1, width: 480, height: 120 }, { source: window });
    answer({ type: 'size', id: 1, width: 480, height: 120 }, { source: null });
    answer({ type: 'size', id: 1, width: 480, height: 120 }, { origin: window.location.origin });
    answer({ type: 'size', id: 1, width: 480, height: 120 }, { origin: 'https://evil.example' });
    // Not one of the two answers, or out of bounds.
    for (const data of [
      null,
      'size',
      [],
      { type: 'size', id: 2, width: 480, height: 120 },
      { type: 'size', id: 1, width: 0, height: 120 },
      { type: 'size', id: 1, width: 480, height: 1e9 },
      { type: 'size', id: 1, width: '480', height: 120 },
      { type: 'size', id: 1, width: Number.NaN, height: 120 },
      { type: 'size', id: 1, width: Number.POSITIVE_INFINITY, height: 120 },
      { type: 'size', id: 1 },
      { type: 'navigate', id: 1, url: 'https://evil.example' },
      { type: 'error', id: 7 },
      { type: 'html', id: 1, html: '<script>alert(1)</script>' },
    ]) {
      answer(data);
    }
    expect(onState).not.toHaveBeenCalled();
    other.remove();
  });

  it('gives the frame up on an error, when it does not answer, and when it loads again', () => {
    const failed = draw();
    failed.load();
    failed.answer({ type: 'error', id: 1 });
    expect(failed.onState).toHaveBeenCalledWith('failed');
    expect(failed.container.querySelector('iframe')).toBeNull();
    cleanup();

    // A diagram that keeps the frame busy (a huge graph): it is removed.
    const silent = draw();
    silent.load();
    act(() => {
      vi.advanceTimersByTime(DIAGRAM_TIMEOUT_MS - 1000);
    });
    expect(silent.onState).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(silent.onState).toHaveBeenCalledWith('failed');
    expect(silent.container.querySelector('iframe')).toBeNull();
    cleanup();

    // A second load: the frame went somewhere else.
    const navigated = draw();
    navigated.load();
    navigated.answer({ type: 'size', id: 1, width: 480, height: 120 });
    act(() => {
      navigated.frame.dispatchEvent(new Event('load'));
    });
    expect(navigated.onState).toHaveBeenLastCalledWith('failed');
    expect(navigated.container.querySelector('iframe')).toBeNull();
  });

  it('asks again when the text changes, and believes the answer to the last text only', () => {
    const { posted, onState, load, answer, rerender } = draw('flowchart LR\n  A');
    load();
    rerender(<MermaidView source={DIAGRAM} onState={onState} />);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(posted).toHaveBeenCalledTimes(2);
    expect(posted.mock.calls[1]?.[0]).toMatchObject({ id: 2, text: DIAGRAM });
    answer({ type: 'size', id: 1, width: 10, height: 10 });
    expect(onState).not.toHaveBeenCalled();
    answer({ type: 'size', id: 2, width: 480, height: 120 });
    expect(onState).toHaveBeenCalledWith('ready');
  });

  it("sends the application's tokens as the palette, and only values that are plain colours", () => {
    const tokens: Record<string, string> = {
      '--color-panel': ' #1c1b1a ',
      '--color-ink': '#F6F5F4',
      '--color-surface-2': 'rgba(255, 255, 255, 0.08)',
      '--color-blue': 'rgb(96 165 250 / 80%)',
      // Not colours: never sent.
      '--color-green': 'url(https://evil.example/leak)',
      '--color-red': 'red; } * { background: url(https://evil.example/leak) }',
      '--color-pink': 'var(--color-red)',
      '--color-orange': '',
    };
    expect(diagramColors((property) => tokens[property] ?? '')).toEqual({
      panel: '#1c1b1a',
      ink: '#F6F5F4',
      'surface-2': 'rgba(255, 255, 255, 0.08)',
      blue: 'rgb(96 165 250 / 80%)',
    });
    expect(DIAGRAM_TOKENS).toContain('on-light');
    // The message carries them next to the text.
    const { posted, load } = draw();
    load();
    expect(posted.mock.calls[0]?.[0]).toHaveProperty('colors');
  });

  it('reads an answer as a size or a failure, within bounds', () => {
    expect(diagramAnswer({ type: 'size', id: 3, width: 1, height: 20_000 }, 3)).toEqual({
      width: 1,
      height: 20_000,
    });
    expect(diagramAnswer({ type: 'error', id: 3 }, 3)).toBe('failed');
    expect(diagramAnswer({ type: 'size', id: 3, width: 20_001, height: 10 }, 3)).toBeNull();
    expect(diagramAnswer({ type: 'size', id: 3, width: -5, height: 10 }, 3)).toBeNull();
    expect(diagramAnswer({ type: 'error', id: 4 }, 3)).toBeNull();
  });
});
