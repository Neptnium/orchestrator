// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, press, render } from '../../../test/dom';
import { usePaletteResults } from './CommandPalette';
import type { PaletteGroupId, PaletteItem } from './items';

afterEach(cleanup);

/**
 * A palette item.
 *
 * @param group - Its group.
 * @param title - Its title.
 * @returns The item.
 */
function item(group: PaletteGroupId, title: string): PaletteItem {
  return { id: `${group}:${title}`, group, title, run: () => undefined };
}

/** Test harness: the hook's selection and a field that forwards keys. */
function Harness({
  items,
  onChoose,
  query = '',
}: {
  items: readonly PaletteItem[];
  onChoose: (item: PaletteItem) => void;
  query?: string;
}) {
  const { rows, index, onKeyDown } = usePaletteResults({ query, items, onChoose });
  return (
    <input aria-label="field" data-selected={rows[index]?.item.id ?? ''} onKeyDown={onKeyDown} />
  );
}

const actions = [
  item('actions', 'New chat'),
  item('actions', 'Keyboard shortcuts'),
  item('actions', 'Sign out'),
];

/** The id the harness reports as selected. */
function selected(): string {
  return document.querySelector('input')?.getAttribute('data-selected') ?? '';
}

describe('usePaletteResults selection', () => {
  it('keeps the chosen row when rows are inserted above it', () => {
    const onChoose = vi.fn();
    const view = render(<Harness items={actions} onChoose={onChoose} />);
    const field = document.querySelector('input') as HTMLInputElement;
    press(field, 'ArrowDown');
    expect(selected()).toBe('actions:Keyboard shortcuts');
    // Recent sessions arrive and are listed above the actions.
    view.rerender(
      <Harness items={[item('recent', 'Fix the login'), ...actions]} onChoose={onChoose} />,
    );
    expect(selected()).toBe('actions:Keyboard shortcuts');
    press(field, 'Enter');
    expect(onChoose).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'actions:Keyboard shortcuts' }),
    );
  });

  it('follows the first row until the user moves, and falls back when the chosen row disappears', () => {
    const view = render(<Harness items={actions} onChoose={vi.fn()} />);
    view.rerender(
      <Harness items={[item('recent', 'Fix the login'), ...actions]} onChoose={vi.fn()} />,
    );
    expect(selected()).toBe('recent:Fix the login');

    const field = document.querySelector('input') as HTMLInputElement;
    press(field, 'End');
    expect(selected()).toBe('actions:Sign out');
    view.rerender(
      <Harness
        items={[item('recent', 'Fix the login'), ...actions.slice(0, 2)]}
        onChoose={vi.fn()}
      />,
    );
    // The chosen row is gone: the row now at its place (clamped) is selected.
    expect(selected()).toBe('actions:Keyboard shortcuts');
  });

  it('starts at the first row again when the query returns to an earlier string', () => {
    const view = render(<Harness items={actions} onChoose={vi.fn()} />);
    const field = document.querySelector('input') as HTMLInputElement;
    press(field, 'End');
    expect(selected()).toBe('actions:Sign out');
    view.rerender(<Harness items={actions} query="s" onChoose={vi.fn()} />);
    view.rerender(<Harness items={actions} onChoose={vi.fn()} />);
    expect(selected()).toBe('actions:New chat');
  });
});
