// @vitest-environment jsdom
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, click, render } from '../../test/dom';
import { InheritedField, inheritedText, type InheritedSource } from './InheritedField';

afterEach(cleanup);

const ORGANIZATION: InheritedSource = {
  label: 'Organization default',
  value: '2 vCPU',
  link: { href: '/settings/organization/policies', label: 'Settings › Organization › Policies' },
};

/** A project field wired to state, like a settings row uses it. */
function Controlled({ initial }: { initial: string | null }) {
  const [value, setValue] = useState(initial);
  return (
    <InheritedField
      source={ORGANIZATION}
      overridden={value !== null}
      onReset={() => {
        setValue(null);
      }}
    >
      <output>{value ?? '2 vCPU'}</output>
    </InheritedField>
  );
}

/** The inheritance line under the field. */
function line(): HTMLElement {
  const element = document.querySelector<HTMLElement>('[data-inherited]');
  if (element === null) throw new Error('no inheritance line');
  return element;
}

describe('InheritedField', () => {
  it('shows the inherited value, where it comes from and a link to that page', () => {
    render(
      <InheritedField source={ORGANIZATION} overridden={false} id="cpu-inherited">
        <input aria-label="CPU" aria-describedby="cpu-inherited" />
      </InheritedField>,
    );
    expect(line().dataset.inherited).toBe('inherited');
    expect(line().id).toBe('cpu-inherited');
    expect(line().textContent).toContain('Organization default: 2 vCPU.');
    const link = document.querySelector<HTMLAnchorElement>('a');
    expect(link?.getAttribute('href')).toBe('/settings/organization/policies');
    expect(link?.textContent).toBe('Set in Settings › Organization › Policies');
    expect(document.body.textContent).not.toContain('Reset to inherited');
  });

  it('says what a set value overrides and offers a reset', () => {
    render(<InheritedField source={ORGANIZATION} overridden onReset={() => undefined} />);
    expect(line().dataset.inherited).toBe('overridden');
    expect(line().textContent).toContain('Overrides the organization default of 2 vCPU.');
    expect(document.querySelector<HTMLButtonElement>('button')?.textContent).toBe(
      'Reset to inherited',
    );
  });

  it('resets to the inherited value and then shows it as inherited', () => {
    render(<Controlled initial="4 vCPU" />);
    expect(document.querySelector('output')?.textContent).toBe('4 vCPU');
    click(document.querySelector<HTMLButtonElement>('button')!);
    expect(document.querySelector('output')?.textContent).toBe('2 vCPU');
    expect(line().dataset.inherited).toBe('inherited');
    expect(document.querySelector<HTMLButtonElement>('button')).toBeNull();
  });

  it('has no reset for a viewer who cannot edit, and disables it while saving', () => {
    render(<InheritedField source={ORGANIZATION} overridden />);
    expect(document.querySelector<HTMLButtonElement>('button')).toBeNull();
    cleanup();
    const onReset = vi.fn();
    render(
      <InheritedField
        source={ORGANIZATION}
        overridden
        onReset={onReset}
        resetting
        resetLabel="Reset CPU to inherited"
      />,
    );
    const reset = document.querySelector<HTMLButtonElement>('button')!;
    expect(reset.disabled).toBe(true);
    expect(reset.getAttribute('aria-label')).toBe('Reset CPU to inherited');
    click(reset);
    expect(onReset).not.toHaveBeenCalled();
  });

  it('navigates in the app on a plain click and leaves modified clicks to the browser', () => {
    const onNavigate = vi.fn();
    render(
      <InheritedField
        source={{ ...ORGANIZATION, link: { ...ORGANIZATION.link!, onNavigate } }}
        overridden={false}
      />,
    );
    const link = document.querySelector<HTMLAnchorElement>('a')!;
    // Runs after React's handler: records whether it kept the browser from
    // following the link, then stops jsdom from navigating.
    const followed: boolean[] = [];
    const record = (event: MouseEvent): void => {
      followed.push(!event.defaultPrevented);
      event.preventDefault();
    };
    document.addEventListener('click', record);
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith('/settings/organization/policies');
    link.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, metaKey: true }),
    );
    document.removeEventListener('click', record);
    expect(followed).toEqual([false, true]);
    expect(onNavigate).toHaveBeenCalledOnce();
  });

  it('names who sets a value no page sets, and the level alone when the value is unreadable', () => {
    const server: InheritedSource = {
      label: 'Server default',
      note: 'Set by the server administrator',
    };
    render(<InheritedField source={server} overridden={false} />);
    expect(document.querySelector<HTMLAnchorElement>('a')).toBeNull();
    expect(line().textContent).toBe('Server default.Set by the server administrator.');
    expect(inheritedText(server)).toBe('Server default');
    expect(inheritedText(ORGANIZATION)).toBe('Organization default: 2 vCPU');
  });
});
