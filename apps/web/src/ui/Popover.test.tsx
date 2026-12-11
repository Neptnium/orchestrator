// @vitest-environment jsdom
import { useRef, useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  button,
  cleanup,
  click,
  focused,
  pointerDown,
  press,
  queryByRole,
  render,
} from '../../test/dom';
import { Popover } from './Popover';

/** A bell button opening a notifications popover, and another control. */
function Notifications({ empty = false }: { empty?: boolean }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        ref={anchor}
        type="button"
        aria-label="Notifications"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          setOpen(!open);
        }}
      >
        bell
      </button>
      <button type="button">Elsewhere</button>
      <Popover
        open={open}
        onClose={() => {
          setOpen(false);
        }}
        anchorRef={anchor}
        label="Notifications"
      >
        {empty ? <p>No notifications yet.</p> : <button type="button">Clear all</button>}
      </Popover>
    </>
  );
}

afterEach(cleanup);

describe('Popover', () => {
  it('opens as a named dialog, in a portal, with focus inside', () => {
    render(<Notifications />);
    click(button('Notifications'));
    const dialog = queryByRole('dialog');
    expect(dialog?.getAttribute('aria-label')).toBe('Notifications');
    expect(dialog?.closest('[data-v2-layer]')?.classList.contains('v2')).toBe(true);
    expect(focused()).toBe(button('Clear all'));
    expect(button('Notifications').getAttribute('aria-expanded')).toBe('true');
  });

  it('focuses the surface itself when it has nothing focusable', () => {
    render(<Notifications empty />);
    click(button('Notifications'));
    expect(focused()).toBe(queryByRole('dialog'));
  });

  it('closes with Escape and gives focus back to the anchor', () => {
    render(<Notifications />);
    click(button('Notifications'));
    const event = press(focused()!, 'Escape');
    expect(event.defaultPrevented).toBe(true);
    expect(queryByRole('dialog')).toBeNull();
    expect(focused()).toBe(button('Notifications'));
  });

  it('closes on a press outside', () => {
    render(<Notifications />);
    click(button('Notifications'));
    pointerDown(document.body);
    expect(queryByRole('dialog')).toBeNull();
    expect(focused()).toBe(button('Notifications'));
  });

  it('leaves focus on the control that was pressed outside', () => {
    render(<Notifications />);
    click(button('Notifications'));
    const elsewhere = button('Elsewhere');
    pointerDown(elsewhere);
    elsewhere.focus();
    expect(queryByRole('dialog')).toBeNull();
    expect(focused()).toBe(elsewhere);
  });

  it('does not count a press inside as outside', () => {
    render(<Notifications />);
    click(button('Notifications'));
    pointerDown(button('Clear all'));
    expect(queryByRole('dialog')).not.toBeNull();
  });

  it('toggles from its anchor without the outside press closing it first', () => {
    render(<Notifications />);
    click(button('Notifications'));
    pointerDown(button('Notifications'));
    expect(queryByRole('dialog')).not.toBeNull();
    click(button('Notifications'));
    expect(queryByRole('dialog')).toBeNull();
  });
});
