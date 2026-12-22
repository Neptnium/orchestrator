// @vitest-environment jsdom
import { sessionDisplayTitle } from '@app/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  hasText,
  renderApp,
  settle,
  typeInto,
  waitFor,
  type RenderAppOptions,
  type RenderedApp,
} from '../../../test/app';
import { cleanup, click, press, queryByRole } from '../../../test/dom';
import { project, workerBySlug } from '../../../test/fixtures/v2';
import { organizationAccount } from '../../../test/fixtures/v2/organizations/data';
import { closeOverlay } from './overlay-state';

afterEach(() => {
  closeOverlay();
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

/** The palette dialog, or null. */
function palette(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[role="dialog"][aria-label="Command palette"]');
}

/** The shortcuts dialog, or null. */
function shortcutsDialog(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[role="dialog"][aria-label="Keyboard shortcuts"]');
}

/** The palette's search field. */
function search(): HTMLInputElement {
  const input = palette()?.querySelector<HTMLInputElement>('input[role="combobox"]');
  if (input === null || input === undefined) throw new Error('The palette is not open');
  return input;
}

/** Titles of the palette's rows, in order. */
function rowTitles(): string[] {
  return Array.from(palette()?.querySelectorAll('[role="option"]') ?? []).map(
    (option) => option.firstElementChild?.nextElementSibling?.firstElementChild?.textContent ?? '',
  );
}

/** Headings of the palette's groups. */
function headings(): string[] {
  return Array.from(palette()?.querySelectorAll('[role="group"]') ?? []).map(
    (group) => group.getAttribute('aria-label') ?? '',
  );
}

/** The selected row's text. */
function selectedRow(): string {
  return palette()?.querySelector('[role="option"][aria-selected="true"]')?.textContent ?? '';
}

/**
 * Renders the app, opens the palette with Ctrl+K and waits for its lists.
 *
 * @param options - Render options.
 * @returns The app.
 */
async function openPalette(options: Partial<RenderAppOptions> = {}): Promise<RenderedApp> {
  const app = await renderApp({ route: '/', ...options });
  await waitFor(() => document.getElementById('main'));
  press(document.body, 'k', { ctrlKey: true });
  await waitFor(() => palette());
  await waitFor(() => headings().includes('Recent sessions'));
  return app;
}

/**
 * Types a query into the palette.
 *
 * @param text - The query.
 */
function type(text: string): void {
  typeInto(search(), text);
}

describe('opening and closing', () => {
  it('opens with Ctrl+K from the page, focuses the field, and closes with Ctrl+K and Escape', async () => {
    await openPalette();
    expect(document.activeElement).toBe(search());
    expect(headings()).toEqual(['Recent sessions', 'Actions', 'Navigation']);
    press(search(), 'k', { ctrlKey: true });
    await waitFor(() => palette() === null);

    press(document.body, 'k', { ctrlKey: true });
    await waitFor(() => palette());
    press(search(), 'Escape');
    await waitFor(() => palette() === null);
  });

  it('opens from a text field of the page too', async () => {
    await renderApp({ route: '/' });
    await waitFor(() => document.querySelector('nav[aria-label="Main"]'));
    const field = document.createElement('textarea');
    document.body.append(field);
    field.focus();
    press(field, 'k', { ctrlKey: true });
    await waitFor(() => palette());
  });

  it('does not open on the login page, signed out', async () => {
    await renderApp({ route: '/login', authenticated: false });
    press(document.body, 'k', { ctrlKey: true });
    await settle();
    expect(palette()).toBeNull();
  });
});

describe('searching', () => {
  it('finds a session by title, highlights the match and opens it with Enter', async () => {
    const app = await openPalette();
    const title = sessionDisplayTitle(workerBySlug('elf-run').summary);
    type('footing');
    await waitFor(() => headings().includes('Sessions'));
    expect(rowTitles()[0]).toBe(title);
    expect(palette()?.querySelector('mark')?.textContent).toBe('footing');
    press(search(), 'Enter');
    await waitFor(() => palette() === null);
    await waitFor(
      () =>
        app.router.state.location.pathname === `/sessions/${workerBySlug('elf-run').summary.id}`,
    );
  });

  it('finds a project and its pages, and navigates with a click', async () => {
    const app = await openPalette();
    type(project.name);
    await waitFor(() => rowTitles().includes(project.name));
    const row = Array.from(palette()?.querySelectorAll<HTMLElement>('[role="option"]') ?? []).find(
      (option) => option.textContent === `${project.name}Project`,
    );
    expect(row).toBeDefined();
    row?.click();
    // The project page redirects to the board when the board is registered.
    await waitFor(() => app.router.state.location.pathname.startsWith(`/projects/${project.id}`));
  });

  it('finds an action through a keyword', async () => {
    await openPalette();
    type('logout');
    await waitFor(() => rowTitles().includes('Sign out'));
    expect(headings()[0]).toBe('Actions');
    expect(rowTitles()[0]).toBe('Sign out');
  });

  it('shows an empty state when nothing matches', async () => {
    await openPalette();
    type('zzzzzzzz');
    await waitFor(() => hasText('No results', palette() ?? document.body));
    expect(rowTitles()).toEqual([]);
    expect(search().hasAttribute('aria-activedescendant')).toBe(false);
  });

  it('shows a loading state until the lists arrive', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await renderApp({
      route: '/settings',
      respond: async ({ pathname }) => {
        if (pathname === '/api/projects' || pathname === '/api/sessions') await held;
        return undefined;
      },
    });
    await waitFor(() => document.getElementById('main'));
    press(document.body, 'k', { ctrlKey: true });
    await waitFor(() => palette());
    await waitFor(() => hasText('Loading…', palette() ?? document.body));
    // The actions are there while the lists load.
    expect(rowTitles()).toContain('Sign out');
    release();
    await waitFor(() => headings().includes('Recent sessions'));
    expect(hasText('Loading…', palette() ?? document.body)).toBe(false);
  });
});

describe('keyboard navigation', () => {
  it('moves the selection with the arrow keys, wrapping at both ends', async () => {
    await openPalette();
    const count = rowTitles().length;
    expect(count).toBeGreaterThan(2);
    const first = selectedRow();
    expect(search().getAttribute('aria-activedescendant')).toBe(
      palette()?.querySelector('[role="option"][aria-selected="true"]')?.id,
    );
    press(search(), 'ArrowDown');
    expect(selectedRow()).not.toBe(first);
    press(search(), 'ArrowUp');
    expect(selectedRow()).toBe(first);
    press(search(), 'ArrowUp');
    expect(
      palette()?.querySelectorAll('[role="option"]')[count - 1]?.getAttribute('aria-selected'),
    ).toBe('true');
    press(search(), 'ArrowDown');
    expect(selectedRow()).toBe(first);
    press(search(), 'End');
    expect(
      palette()?.querySelectorAll('[role="option"]')[count - 1]?.getAttribute('aria-selected'),
    ).toBe('true');
    press(search(), 'Home');
    expect(selectedRow()).toBe(first);
  });

  it('starts at the best match again when the query changes', async () => {
    await openPalette();
    press(search(), 'ArrowDown');
    press(search(), 'ArrowDown');
    type('new');
    await waitFor(() => rowTitles().includes('New chat'));
    expect(palette()?.querySelector('[role="option"]')?.getAttribute('aria-selected')).toBe('true');
  });

  it('opens the new chat page with Enter and closes the palette', async () => {
    const { router } = await openPalette();
    type('new chat');
    await waitFor(() => rowTitles()[0] === 'New chat');
    press(search(), 'Enter');
    await waitFor(() => palette() === null);
    await waitFor(() => router.state.location.pathname === '/chat/new');
  });

  it('ignores Enter while an input method is composing', async () => {
    await openPalette();
    type('new chat');
    await waitFor(() => rowTitles()[0] === 'New chat');
    press(search(), 'Enter', { isComposing: true });
    expect(palette()).not.toBeNull();
  });

  it('keeps focus in the palette on Tab', async () => {
    await openPalette();
    press(search(), 'Tab');
    expect(palette()?.contains(document.activeElement)).toBe(true);
  });
});

describe('permissions', () => {
  /** Titles of the settings rows for a query, once the palette lists them. */
  async function settingsFor(query: string, options: Partial<RenderAppOptions>): Promise<string[]> {
    await openPalette(options);
    type(query);
    await settle();
    return rowTitles();
  }

  it('lists instance administration for an administrator', async () => {
    // The former page name finds the section that holds single sign-on now.
    const titles = await settingsFor('single sign', {});
    expect(titles).toContain('Sign-in › Single sign-on');
  });

  it('leaves out administration entries for a non-admin member', async () => {
    const options = { mock: { organizationAccount: organizationAccount('member', false) } };
    expect(await settingsFor('single sign', options)).not.toContain('Sign-in › Single sign-on');
    closeOverlay();
    cleanup();
    expect(await settingsFor('source control', options)).not.toContain('Source control');
  });

  it.each([
    ['grants', 'People › Teams', '/settings/organization/teams'],
    ['invite by email', 'People › Invitations', '/settings/organization/invitations'],
    ['scim', 'Sign-in › Provisioning', '/settings/organization/provisioning'],
    ['your data', 'Account › Your data', '/settings/data'],
    ['paused', 'Sandboxes › Running', '/settings/sandboxes'],
    ['proposals to review', 'Knowledge › Memory', '/settings/memory'],
  ])(
    'opens the tab that holds "%s" (%s), not its section’s first tab',
    async (query, title, path) => {
      const { router } = await openPalette({
        mock: { organizationAccount: organizationAccount('owner', true) },
      });
      type(query);
      await waitFor(() => rowTitles().includes(title));
      const option = Array.from(
        palette()?.querySelectorAll<HTMLElement>('[role="option"]') ?? [],
      ).find((candidate) => candidate.textContent.includes(title))!;
      click(option);
      await waitFor(() => palette() === null);
      await waitFor(() => router.state.location.pathname === path);
    },
  );

  it('offers only the tabs the viewer may open', async () => {
    const member = { mock: { organizationAccount: organizationAccount('member', false) } };
    const forMember = await settingsFor('knowledge', member);
    expect(forMember.filter((title) => title.startsWith('Knowledge'))).toEqual([
      'Knowledge › Context',
    ]);
    closeOverlay();
    cleanup();
    // An owner who does not administer the instance: provisioning, not single sign-on.
    const owner = { mock: { organizationAccount: organizationAccount('owner', false) } };
    const forOwner = await settingsFor('sign-in', owner);
    expect(forOwner.filter((title) => title.startsWith('Sign-in'))).toEqual([
      'Sign-in › Provisioning',
    ]);
  });

  it('still lists personal settings for a member', async () => {
    const titles = await settingsFor('agent accounts', {
      mock: { organizationAccount: organizationAccount('member', false) },
    });
    expect(titles).toContain('Agent accounts');
  });

  it('offers New chat only to roles that can create sessions', async () => {
    const viewer = { mock: { organizationAccount: organizationAccount('viewer', false) } };
    expect(await settingsFor('new chat', viewer)).not.toContain('New chat');
    closeOverlay();
    cleanup();
    expect(await settingsFor('new chat', {})).toContain('New chat');
  });
});

describe('keyboard shortcuts dialog', () => {
  it('opens with "?", lists the shortcuts by group, and closes with Escape', async () => {
    await renderApp({ route: '/' });
    await waitFor(() => document.querySelector('nav[aria-label="Main"]'));
    press(document.body, '?', { shiftKey: true });
    await waitFor(() => shortcutsDialog());
    const dialog = shortcutsDialog();
    const groups = Array.from(dialog?.querySelectorAll('h3') ?? []).map((h) => h.textContent);
    expect(groups).toEqual(['General', 'Chat', 'Board']);
    expect(hasText('Open the command palette', dialog ?? document.body)).toBe(true);
    expect(hasText('Ctrl+K', dialog ?? document.body)).toBe(true);
    press(document.activeElement ?? document.body, 'Escape');
    await waitFor(() => shortcutsDialog() === null);
  });

  it('filters the shortcuts by name or keys', async () => {
    await renderApp({ route: '/' });
    await waitFor(() => document.querySelector('nav[aria-label="Main"]'));
    press(document.body, '?', { shiftKey: true });
    await waitFor(() => shortcutsDialog());
    const input = shortcutsDialog()?.querySelector('input');
    if (input === null || input === undefined) throw new Error('No search field');
    typeInto(input, 'ctrl k');
    await waitFor(() => hasText('Open the command palette', shortcutsDialog() ?? document.body));
    expect(hasText('Send the message', shortcutsDialog() ?? document.body)).toBe(false);
    typeInto(input, 'zzzz');
    await waitFor(() => hasText('No matching shortcuts', shortcutsDialog() ?? document.body));
  });

  it('does not open while typing in a text field', async () => {
    await renderApp({ route: '/' });
    await waitFor(() => document.querySelector('nav[aria-label="Main"]'));
    const field = document.createElement('input');
    document.body.append(field);
    field.focus();
    press(field, '?', { shiftKey: true });
    await settle();
    expect(shortcutsDialog()).toBeNull();
  });

  it('opens from the palette and replaces it', async () => {
    await openPalette();
    type('keyboard shortcuts');
    await waitFor(() => rowTitles()[0] === 'Keyboard shortcuts');
    expect(palette()?.textContent).toContain('?');
    press(search(), 'Enter');
    await waitFor(() => shortcutsDialog());
    expect(palette()).toBeNull();
    expect(queryByRole('dialog')?.getAttribute('aria-label')).toBe('Keyboard shortcuts');
  });

  it('does not open the palette over another modal dialog', async () => {
    await renderApp({ route: '/' });
    await waitFor(() => document.querySelector('nav[aria-label="Main"]'));
    const other = document.createElement('div');
    other.setAttribute('role', 'dialog');
    other.setAttribute('aria-modal', 'true');
    document.body.append(other);
    press(other, 'k', { ctrlKey: true });
    await settle();
    expect(palette()).toBeNull();
  });
});

describe('phone', () => {
  it('opens the palette as a full-width sheet', async () => {
    await openPalette({ mobile: true });
    const dialog = palette();
    expect(dialog?.className).toContain('mobile:w-full');
    expect(dialog?.className).toContain('mobile:top-0');
  });
});

describe('the current project', () => {
  it("offers New task for the open session's project when the session list does not hold it", async () => {
    // A teammate's worker: the member's own session list leaves it out.
    const worker = workerBySlug('elf-run').summary;
    await renderApp({
      route: `/sessions/${worker.id}`,
      respond: ({ method, pathname }) =>
        method === 'GET' && pathname === '/api/sessions'
          ? { status: 200, contentType: 'application/json', body: '[]' }
          : undefined,
    });
    await waitFor(() => document.getElementById('main'));
    press(document.body, 'k', { ctrlKey: true });
    await waitFor(() => palette());
    await waitFor(() => rowTitles().includes(`New task in ${project.name}`));
  });
});
