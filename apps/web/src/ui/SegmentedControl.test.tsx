// @vitest-environment jsdom
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { allByRole, cleanup, click, focused, press, queryByRole, render } from '../../test/dom';
import { SegmentedControl } from './SegmentedControl';

type Panel = 'info' | 'files' | 'review';

const OPTIONS = [
  { value: 'info', label: 'Info' },
  { value: 'files', label: 'Files', panelId: 'files-panel' },
  { value: 'review', label: 'Review' },
] as const;

/** The control wired to state; `onChange` spies on every change. */
function Controlled({ onChange }: { onChange?: (value: Panel) => void }) {
  const [value, setValue] = useState<Panel>('files');
  return (
    <SegmentedControl
      label="Side panel"
      options={OPTIONS}
      value={value}
      onChange={(next) => {
        onChange?.(next);
        setValue(next);
      }}
    />
  );
}

/** Label of the selected tab. */
function selected(): string | undefined {
  return allByRole('tab')
    .find((tab) => tab.getAttribute('aria-selected') === 'true')
    ?.textContent.trim();
}

afterEach(cleanup);

describe('SegmentedControl', () => {
  it('is a named tab list with one selected tab and one tab stop', () => {
    render(<Controlled />);
    expect(queryByRole('tablist')?.getAttribute('aria-label')).toBe('Side panel');
    const tabs = allByRole('tab');
    expect(tabs.map((tab) => tab.tagName)).toEqual(['BUTTON', 'BUTTON', 'BUTTON']);
    expect(tabs.map((tab) => tab.getAttribute('aria-selected'))).toEqual([
      'false',
      'true',
      'false',
    ]);
    expect(tabs.map((tab) => tab.tabIndex)).toEqual([-1, 0, -1]);
    expect(tabs[1]?.getAttribute('aria-controls')).toBe('files-panel');
  });

  it('selects a segment on click', () => {
    const onChange = vi.fn();
    render(<Controlled onChange={onChange} />);
    click(allByRole('tab')[2]!);
    expect(onChange).toHaveBeenCalledExactlyOnceWith('review');
    expect(selected()).toBe('Review');
  });

  it('does not report a click on the selected segment', () => {
    const onChange = vi.fn();
    render(<Controlled onChange={onChange} />);
    click(allByRole('tab')[1]!);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('moves selection and focus with the arrow keys, wrapping around', () => {
    render(<Controlled />);
    const tabs = allByRole('tab');
    tabs[1]!.focus();

    expect(press(tabs[1]!, 'ArrowRight').defaultPrevented).toBe(true);
    expect(selected()).toBe('Review');
    expect(focused()).toBe(tabs[2]);

    press(tabs[2]!, 'ArrowRight');
    expect(selected()).toBe('Info');
    expect(focused()).toBe(tabs[0]);

    press(tabs[0]!, 'ArrowLeft');
    expect(selected()).toBe('Review');
    expect(focused()).toBe(tabs[2]);

    press(tabs[2]!, 'ArrowUp');
    expect(selected()).toBe('Files');
    press(tabs[1]!, 'ArrowDown');
    expect(selected()).toBe('Review');
  });

  it('jumps to the ends with Home and End', () => {
    render(<Controlled />);
    const tabs = allByRole('tab');
    tabs[1]!.focus();
    press(tabs[1]!, 'End');
    expect(selected()).toBe('Review');
    expect(focused()).toBe(tabs[2]);
    press(tabs[2]!, 'Home');
    expect(selected()).toBe('Info');
    expect(focused()).toBe(tabs[0]);
    expect(allByRole('tab').map((tab) => tab.tabIndex)).toEqual([0, -1, -1]);
  });

  it('leaves other keys alone', () => {
    const onChange = vi.fn();
    render(<Controlled onChange={onChange} />);
    const event = press(allByRole('tab')[1]!, 'a');
    expect(event.defaultPrevented).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
  });
});
