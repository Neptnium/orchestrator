// @vitest-environment jsdom
import { act, useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { SegmentedControl } from '../src/ui/SegmentedControl';
import { renderApp, settle, waitFor } from './app';
import { cleanup, click, press, render } from './dom';
import { project } from './fixtures/v2/shared/project';

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function Choice() {
  const [value, setValue] = useState<'off' | 'review' | 'auto'>('review');
  return (
    <SegmentedControl
      label="Agent memory"
      semantics="radio"
      value={value}
      onChange={setValue}
      options={[
        { value: 'off', label: 'Off' },
        { value: 'review', label: 'Review' },
        { value: 'auto', label: 'Automatic' },
      ]}
    />
  );
}

describe('segmented control as a radio group', () => {
  it('exposes a radio group with one checked radio and arrow keys that select', async () => {
    render(<Choice />);
    const group = document.querySelector('[role="radiogroup"][aria-label="Agent memory"]')!;
    expect(group).not.toBeNull();
    const radios = [...group.querySelectorAll<HTMLElement>('[role="radio"]')];
    expect(radios.map((radio) => radio.getAttribute('aria-checked'))).toEqual([
      'false',
      'true',
      'false',
    ]);
    expect(document.querySelector('[role="tab"], [role="tablist"]')).toBeNull();
    await act(async () => {
      press(radios[1]!, 'ArrowRight');
      await settle();
    });
    expect(
      [...group.querySelectorAll('[role="radio"]')].map((radio) =>
        radio.getAttribute('aria-checked'),
      ),
    ).toEqual(['false', 'false', 'true']);
  });
});

describe('radio group keyboard pattern', () => {
  it('keeps one Tab stop on the checked radio, and arrows move focus and the choice', async () => {
    render(
      <>
        <button type="button">Before</button>
        <Choice />
        <button type="button">After</button>
      </>,
    );
    const radios = () => [...document.querySelectorAll<HTMLElement>('[role="radio"]')];
    // Tab enters on the checked radio and leaves after it: the others are out of the Tab order.
    expect(radios().map((radio) => radio.tabIndex)).toEqual([-1, 0, -1]);
    const tabbable = [...document.querySelectorAll<HTMLElement>('button')].filter(
      (element) => element.tabIndex >= 0,
    );
    expect(tabbable.map((element) => element.textContent)).toEqual(['Before', 'Review', 'After']);
    radios()[1]!.focus();
    await act(async () => {
      press(radios()[1]!, 'ArrowLeft');
      await settle();
    });
    expect(document.activeElement?.textContent).toBe('Off');
    expect(radios().map((radio) => radio.tabIndex)).toEqual([0, -1, -1]);
    await act(async () => {
      press(radios()[0]!, 'ArrowLeft');
      await settle();
    });
    // Arrows wrap around, as in a native radio group.
    expect(document.activeElement?.textContent).toBe('Automatic');
    expect(radios()[2]!.getAttribute('aria-checked')).toBe('true');
  });
});

describe('settings that pick one value', () => {
  it('draws Agent memory as a radio group', async () => {
    await renderApp({ route: `/?settings=${project.id}&settingsTab=memory` });
    const group = await waitFor(() =>
      document.querySelector('[role="radiogroup"][aria-label="Agent memory"]'),
    );
    const automatic = [...group.querySelectorAll<HTMLElement>('[role="radio"]')].find(
      (radio) => radio.textContent === 'Automatic',
    )!;
    await act(async () => {
      click(automatic);
      await settle();
    });
    await waitFor(() => automatic.getAttribute('aria-checked') === 'true');
  });

  it('draws Agent merges as a radio group', async () => {
    await renderApp({ route: `/?settings=${project.id}&settingsTab=repositories` });
    await waitFor(() => document.querySelector('[role="radiogroup"][aria-label="Agent merges"]'));
  });
});
