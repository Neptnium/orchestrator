// @vitest-environment jsdom
import { act, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  allByRole,
  button,
  cleanup,
  click,
  focused,
  pointerDown,
  press,
  queryByRole,
  render,
} from '../../test/dom';
import { DropdownTrigger } from './DropdownTrigger';
import { Menu, type MenuItem } from './Menu';

type Mode = 'ask' | 'auto' | 'manual' | 'never' | 'auto-approve';

const ITEMS: MenuItem<Mode>[] = [
  { value: 'ask', label: 'Approve for me', description: 'Asks before risky tools' },
  { value: 'auto', label: 'Auto', description: 'Runs safe tools, asks for the rest' },
  { value: 'manual', label: 'Manual', disabled: true },
  { value: 'never', label: 'Never ask' },
  { value: 'auto-approve', label: 'Auto-approve', description: 'Never asks' },
];

/** A radio menu wired to state; `onSelect` spies on choices. */
function ApprovalMenu({ onSelect }: { onSelect?: (value: Mode) => void }) {
  const [value, setValue] = useState<Mode>('auto');
  return (
    <>
      <Menu
        label="Approval mode"
        items={ITEMS}
        value={value}
        onSelect={(next) => {
          onSelect?.(next);
          setValue(next);
        }}
        renderTrigger={(props) => (
          <DropdownTrigger {...props}>
            {ITEMS.find((item) => item.value === value)?.label}
          </DropdownTrigger>
        )}
      />
      <button type="button">Elsewhere</button>
    </>
  );
}

/** The menu trigger. */
function trigger(): HTMLButtonElement {
  const found = document.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]');
  if (found === null) throw new Error('No menu trigger');
  return found;
}

/** Label of the focused menu item. */
function focusedLabel(): string | undefined {
  const active = focused();
  if (!(active instanceof HTMLElement) || !active.matches('[role^="menuitem"]')) return undefined;
  return active.querySelector('.text-ui')?.textContent ?? undefined;
}

/** Opens the menu with a click on the trigger. */
function openByClick(): HTMLElement {
  click(trigger());
  const menu = queryByRole('menu');
  if (menu === null) throw new Error('The menu did not open');
  return menu;
}

afterEach(cleanup);

describe('Menu', () => {
  it('opens on click with the selected item focused and checked', () => {
    render(<ApprovalMenu />);
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
    const menu = openByClick();
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
    expect(trigger().getAttribute('aria-controls')).toBe(menu.id);
    expect(menu.getAttribute('aria-label')).toBe('Approval mode');
    expect(focusedLabel()).toBe('Auto');
    const items = allByRole('menuitemradio');
    expect(items.map((item) => item.getAttribute('aria-checked'))).toEqual([
      'false',
      'true',
      'false',
      'false',
      'false',
    ]);
    expect(items[2]?.getAttribute('aria-disabled')).toBe('true');
  });

  it('moves with the arrow keys, skipping disabled items and wrapping', () => {
    render(<ApprovalMenu />);
    const menu = openByClick();
    press(menu, 'ArrowDown');
    expect(focusedLabel()).toBe('Never ask');
    press(menu, 'ArrowDown');
    expect(focusedLabel()).toBe('Auto-approve');
    press(menu, 'ArrowDown');
    expect(focusedLabel()).toBe('Approve for me');
    press(menu, 'ArrowUp');
    expect(focusedLabel()).toBe('Auto-approve');
    press(menu, 'ArrowUp');
    expect(focusedLabel()).toBe('Never ask');
    press(menu, 'ArrowUp');
    expect(focusedLabel()).toBe('Auto');
  });

  it('jumps to the first and last items with Home and End', () => {
    render(<ApprovalMenu />);
    const menu = openByClick();
    press(menu, 'End');
    expect(focusedLabel()).toBe('Auto-approve');
    press(menu, 'Home');
    expect(focusedLabel()).toBe('Approve for me');
  });

  it('jumps to the next item starting with the typed text', () => {
    vi.useFakeTimers();
    try {
      render(<ApprovalMenu />);
      const menu = openByClick();
      // Repeating a letter cycles through the items starting with it.
      press(menu, 'a');
      expect(focusedLabel()).toBe('Auto-approve');
      press(menu, 'a');
      expect(focusedLabel()).toBe('Approve for me');
      // After a pause, typing starts a new search.
      act(() => {
        vi.advanceTimersByTime(600);
      });
      press(menu, 'n');
      expect(focusedLabel()).toBe('Never ask');
      act(() => {
        vi.advanceTimersByTime(600);
      });
      // Several letters form a prefix.
      press(menu, 'a');
      press(menu, 'u');
      press(menu, 't');
      press(menu, 'o');
      press(menu, '-');
      expect(focusedLabel()).toBe('Auto-approve');
    } finally {
      vi.useRealTimers();
    }
  });

  it('chooses with Enter, closes and gives focus back to the trigger', () => {
    const onSelect = vi.fn();
    render(<ApprovalMenu onSelect={onSelect} />);
    const menu = openByClick();
    press(menu, 'End');
    press(menu, 'Enter');
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('auto-approve');
    expect(queryByRole('menu')).toBeNull();
    expect(focused()).toBe(trigger());
    expect(trigger().textContent).toContain('Auto-approve');
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
  });

  it('chooses with Space and with a click', () => {
    const onSelect = vi.fn();
    render(<ApprovalMenu onSelect={onSelect} />);
    press(openByClick(), ' ');
    expect(onSelect).toHaveBeenLastCalledWith('auto');
    openByClick();
    click(allByRole('menuitemradio')[0]!);
    expect(onSelect).toHaveBeenLastCalledWith('ask');
    expect(queryByRole('menu')).toBeNull();
  });

  it('ignores a click on a disabled item', () => {
    const onSelect = vi.fn();
    render(<ApprovalMenu onSelect={onSelect} />);
    openByClick();
    click(allByRole('menuitemradio')[2]!);
    expect(onSelect).not.toHaveBeenCalled();
    expect(queryByRole('menu')).not.toBeNull();
  });

  it('closes with Escape and gives focus back to the trigger', () => {
    const onSelect = vi.fn();
    render(<ApprovalMenu onSelect={onSelect} />);
    const menu = openByClick();
    press(menu, 'ArrowDown');
    press(focused()!, 'Escape');
    expect(queryByRole('menu')).toBeNull();
    expect(focused()).toBe(trigger());
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('closes with Tab', () => {
    render(<ApprovalMenu />);
    const event = press(openByClick(), 'Tab');
    expect(event.defaultPrevented).toBe(true);
    expect(queryByRole('menu')).toBeNull();
    expect(focused()).toBe(trigger());
  });

  it('opens from the keyboard: ArrowDown on the selected item, ArrowUp on the last', () => {
    render(<ApprovalMenu />);
    trigger().focus();
    press(trigger(), 'ArrowDown');
    expect(focusedLabel()).toBe('Auto');
    press(focused()!, 'Escape');
    press(trigger(), 'ArrowUp');
    expect(focusedLabel()).toBe('Auto-approve');
  });

  it('closes on a press outside, and toggles from the trigger', () => {
    render(<ApprovalMenu />);
    openByClick();
    pointerDown(button('Elsewhere'));
    expect(queryByRole('menu')).toBeNull();

    openByClick();
    pointerDown(trigger());
    expect(queryByRole('menu')).not.toBeNull();
    click(trigger());
    expect(queryByRole('menu')).toBeNull();
  });

  it('uses plain menu items without a value', () => {
    const onSelect = vi.fn();
    render(
      <Menu
        label="Session actions"
        items={[
          { value: 'pin', label: 'Pin' },
          { value: 'archive', label: 'Archive' },
        ]}
        onSelect={onSelect}
        renderTrigger={(props) => (
          <button type="button" {...props} aria-label="Session actions">
            ⋮
          </button>
        )}
      />,
    );
    click(button('Session actions'));
    const items = allByRole('menuitem');
    expect(items).toHaveLength(2);
    expect(items[0]?.hasAttribute('aria-checked')).toBe(false);
    expect(focused()).toBe(items[0]);
    press(queryByRole('menu')!, 'ArrowDown');
    press(queryByRole('menu')!, 'Enter');
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('archive');
  });
});
