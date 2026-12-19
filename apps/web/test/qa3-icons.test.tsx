// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { BoardStateIcon } from '../src/features/board/BoardStateIcon';
import { SessionStatusIcon } from '../src/features/projects/SessionStatusIcon';
import { SessionActivityIcon } from '../src/features/session/SessionActivityIcon';
import { renderApp, settle, waitFor } from './app';
import { cleanup, click, render } from './dom';
import { organizationAccount } from './fixtures/v2/organizations/data';

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('status glyph of a session waiting on the user', () => {
  it.each(['needs_input', 'blocked'] as const)(
    'draws %s as an amber question mark without a circle',
    (activity) => {
      render(<SessionActivityIcon activity={activity} labelled />);
      const icon = document.querySelector('svg')!;
      expect(icon.getAttribute('data-icon')).toBe('question');
      expect(icon.getAttribute('class')).toContain('text-orange');
      expect(icon.querySelector('circle')).toBeNull();
    },
  );
});

describe('waiting glyph of project session rows and board cards', () => {
  it('draws an amber question mark without a circle', () => {
    render(
      <>
        <SessionStatusIcon state={{ icon: 'message', tone: 'orange', label: 'Needs your input' }} />
        <BoardStateIcon glyph="message" hue="orange" />
      </>,
    );
    const icons = [...document.querySelectorAll('svg')];
    expect(icons.map((icon) => icon.getAttribute('data-icon'))).toEqual(['question', 'question']);
    expect(icons.every((icon) => icon.getAttribute('class')?.includes('text-orange'))).toBe(true);
    expect(icons.every((icon) => icon.querySelector('circle') === null)).toBe(true);
  });
});

describe('Admin group icons', () => {
  it('gives every admin page its own icon, none shared with Jobs', async () => {
    await renderApp({
      route: '/',
      mock: { organizationAccount: organizationAccount('owner', true) },
    });
    const toggle = await waitFor(() =>
      document.querySelector<HTMLButtonElement>(
        'nav[aria-label="Main"] section button[aria-controls]:not(h2 button)',
      ),
    );
    if (toggle.getAttribute('aria-expanded') === 'false') {
      await act(async () => {
        click(toggle);
        await settle();
      });
    }
    const group = Array.from(document.querySelectorAll('nav[aria-label="Main"] section')).find(
      (section) => section.querySelector('h2')?.textContent.includes('Admin'),
    )!;
    const entries = Array.from(group.querySelectorAll('a')).map((link) => ({
      label: link.textContent.trim(),
      icon: link.querySelector('svg')?.getAttribute('data-icon'),
    }));
    expect(entries.length).toBeGreaterThan(10);
    const icons = entries.map((entry) => entry.icon);
    expect(icons.every((icon) => icon !== undefined && icon !== null)).toBe(true);
    const shared = entries.filter((entry, index) => icons.indexOf(entry.icon) !== index);
    expect(shared).toEqual([]);
    expect(icons).not.toContain('list');
  });
});
