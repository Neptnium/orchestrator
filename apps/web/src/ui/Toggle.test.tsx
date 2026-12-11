// @vitest-environment jsdom
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, click, queryByRole, render } from '../../test/dom';
import { Toggle } from './Toggle';

/** A toggle wired to state, like a settings row uses it. */
function Controlled({ initial = false }: { initial?: boolean }) {
  const [checked, setChecked] = useState(initial);
  return <Toggle checked={checked} onCheckedChange={setChecked} label="Auto-merge" />;
}

afterEach(cleanup);

describe('Toggle', () => {
  it('is a real button with the switch role, its state and its name', () => {
    render(<Toggle checked onCheckedChange={() => undefined} label="Notifications" />);
    const toggle = queryByRole('switch');
    expect(toggle?.tagName).toBe('BUTTON');
    expect(toggle?.getAttribute('type')).toBe('button');
    expect(toggle?.getAttribute('aria-checked')).toBe('true');
    expect(toggle?.getAttribute('aria-label')).toBe('Notifications');
  });

  it('reports the flipped value on click', () => {
    const onChange = vi.fn();
    render(<Toggle checked={false} onCheckedChange={onChange} label="Auto-merge" />);
    click(queryByRole('switch')!);
    expect(onChange).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('follows its state when controlled', () => {
    render(<Controlled />);
    const toggle = queryByRole('switch')!;
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    click(toggle);
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    click(toggle);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
  });

  it('does nothing when disabled', () => {
    const onChange = vi.fn();
    render(<Toggle checked onCheckedChange={onChange} label="Locked" disabled />);
    click(queryByRole('switch')!);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('can be named by a visible label instead', () => {
    render(
      <>
        <span id="row-label">Automatically fix CI failures</span>
        <Toggle checked onCheckedChange={() => undefined} aria-labelledby="row-label" />
      </>,
    );
    const toggle = queryByRole('switch')!;
    expect(toggle.getAttribute('aria-labelledby')).toBe('row-label');
    expect(toggle.hasAttribute('aria-label')).toBe(false);
  });

  it('lets a click handler cancel the change', () => {
    const onChange = vi.fn();
    render(
      <Toggle
        checked={false}
        onCheckedChange={onChange}
        label="Guarded"
        onClick={(event) => {
          event.preventDefault();
        }}
      />,
    );
    click(queryByRole('switch')!);
    expect(onChange).not.toHaveBeenCalled();
  });
});
