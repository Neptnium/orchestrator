// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { button, cleanup, press, queryByRole, render } from '../../test/dom';
import { Tooltip } from './Tooltip';

/**
 * Moves the pointer onto an element (React derives `onPointerEnter` from
 * `pointerover`).
 *
 * @param target - Element entered.
 */
function hover(target: Element): void {
  act(() => {
    target.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
  });
}

/**
 * Lets time pass.
 *
 * @param ms - Milliseconds.
 */
function wait(ms: number): void {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('Tooltip', () => {
  function renderTile() {
    render(
      <Tooltip content="Codex">
        {(props) => (
          <button type="button" {...props} aria-label="Use Codex">
            tile
          </button>
        )}
      </Tooltip>,
    );
    return button('Use Codex');
  }

  it('shows after the hover delay and describes its trigger', () => {
    const tile = renderTile();
    hover(tile);
    expect(queryByRole('tooltip')).toBeNull();
    wait(400);
    const tooltip = queryByRole('tooltip');
    expect(tooltip?.textContent).toBe('Codex');
    expect(tile.getAttribute('aria-describedby')).toBe(tooltip?.id);
  });

  it('shows at once on focus and hides on blur', () => {
    const tile = renderTile();
    act(() => {
      tile.focus();
    });
    expect(queryByRole('tooltip')).not.toBeNull();
    act(() => {
      tile.blur();
    });
    expect(queryByRole('tooltip')).toBeNull();
  });

  it('stays hidden after Escape even when a hover delay was pending', () => {
    const tile = renderTile();
    hover(tile);
    act(() => {
      tile.focus();
    });
    expect(queryByRole('tooltip')).not.toBeNull();
    press(tile, 'Escape');
    expect(queryByRole('tooltip')).toBeNull();
    wait(1000);
    expect(queryByRole('tooltip')).toBeNull();
  });
});
