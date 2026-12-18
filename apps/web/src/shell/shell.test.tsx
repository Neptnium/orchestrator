// @vitest-environment jsdom
import { APP_DISPLAY_NAME } from '@app/protocol';
import { PROJECT_BOARD_PATH, projectPageHref } from '../features/projects/paths';
import { project as sampleProject } from '../../test/fixtures/v2/shared/project';
import { act } from 'react';
import { linkOptions } from '@tanstack/react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { field, hasText, named, renderApp, settle, typeInto, waitFor } from '../../test/app';
import { cleanup, click, focused, press } from '../../test/dom';
import { CREATED_SESSION_ID, workerBySlug } from '../../test/fixtures/v2';
import { shellExtensions } from '../app/registry';
import type { ShellExtensions, TopBarActionProps } from './extensions';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

/** Route of the elf-run session. */
const ELF_RUN = `/sessions/${workerBySlug('elf-run').summary.id}`;

/**
 * A registered top-bar action that shows which page it was given.
 *
 * @param props - Page and layout.
 * @returns A button.
 */
function PageProbe({ page, compact }: TopBarActionProps) {
  return (
    <button type="button" aria-label="Probe">
      {page.kind === 'session' ? `session ${page.sessionId}` : 'page'}
      {compact ? ' compact' : ''}
    </button>
  );
}

/** The app's extensions plus one of each kind, as a later feature would register them. */
const EXTENDED: ShellExtensions = {
  navItems: [{ id: 'home', label: 'Home', icon: 'board', link: linkOptions({ to: '/' }) }],
  sidebarSections: [
    ...shellExtensions.sidebarSections,
    {
      id: 'projects',
      Component: () => (
        <section>
          <h2>Projects</h2>
        </section>
      ),
    },
  ],
  sidebarFooter: [
    ...shellExtensions.sidebarFooter,
    { id: 'settings', Component: () => <button type="button">Settings</button> },
  ],
  topBarActions: [...shellExtensions.topBarActions, { id: 'probe', Component: PageProbe }],
  sidePanelTabs: [
    ...shellExtensions.sidePanelTabs,
    {
      id: 'example',
      label: 'Example',
      icon: 'globe',
      Component: ({ sessionId }) => <p>Example of {sessionId}</p>,
      useBadge: () => ({ count: 3, description: 'new' }),
      Toolbar: ({ placement }) => <input aria-label={`Example toolbar (${placement})`} />,
    },
  ],
};

describe('screen shell', () => {
  it('has the main landmarks and a skip link to the content', async () => {
    await renderApp({ route: ELF_RUN });
    expect(document.querySelectorAll('nav[aria-label="Main"]')).toHaveLength(1);
    expect(document.querySelectorAll('header')).toHaveLength(1);
    const main = document.querySelector('main')!;
    expect(main.id).toBe('main');
    expect(named<HTMLAnchorElement>('a', 'Skip to content')?.getAttribute('href')).toBe('#main');
    // The name comes from naming.ts, through the wordmark.
    expect(hasText(APP_DISPLAY_NAME, document.querySelector('nav')!)).toBe(true);
  });

  it('collapses the sidebar to the rail, persists it, and keeps focus on the toggle', async () => {
    await renderApp({ route: ELF_RUN });
    click(named<HTMLButtonElement>('button', 'Hide sidebar')!);
    const rail = document.querySelector('nav[aria-label="Main"]')!;
    expect(rail.parentElement?.style.width).toBe('48px');
    expect(named('[role="separator"]', 'Resize sidebar')).toBeNull();
    expect(localStorage.getItem('shell.sidebarOpen')).toBe('false');
    const show = await waitFor(() => (focused()?.id === 'shell-sidebar-show' ? focused() : null));
    expect(show.getAttribute('aria-label')).toBe('Show sidebar');

    cleanup();
    await renderApp({ route: ELF_RUN });
    expect(document.querySelector('nav')?.parentElement?.style.width).toBe('48px');
    click(named<HTMLButtonElement>('button', 'Show sidebar')!);
    expect(document.querySelector('nav')?.parentElement?.style.width).toBe('248px');
    await waitFor(() => focused()?.getAttribute('aria-label') === 'Hide sidebar');
  });

  it('keeps named nav, project, task and settings controls in the desktop rail', async () => {
    localStorage.setItem('shell.sidebarOpen', 'false');
    const { router } = await renderApp({ route: '/' });
    const main = 'nav[aria-label="Main"]';
    for (const [selector, label] of [
      [`${main} a`, 'Home'],
      [`${main} a`, 'Automations'],
      [`${main} a`, 'cctf-2'],
      [`${main} button`, 'New task'],
      [`${main} button`, 'Settings'],
    ] as const) {
      const control = await waitFor(() => named(selector, label));
      act(() => {
        control.focus();
      });
      expect(focused()).toBe(control);
      const tooltip = await waitFor(() => named('[role="tooltip"]', label));
      expect(control.getAttribute('aria-describedby')).toBe(tooltip.id);
    }
    const project = named<HTMLAnchorElement>(`${main} a`, 'cctf-2')!;
    click(project);
    await waitFor(
      () =>
        router.state.location.pathname === projectPageHref(PROJECT_BOARD_PATH, sampleProject.id),
    );
    expect(project.getAttribute('aria-current')).toBe('page');
    click(named(`${main} button`, 'Settings')!);
    await waitFor(() => router.state.location.pathname === '/settings');
    expect(document.querySelector(main)).toBeNull();
  });

  it('resizes the sidebar with the keyboard and restores the width on reload', async () => {
    localStorage.setItem('shell.sidePanelOpen', 'true');
    await renderApp({ route: ELF_RUN, width: 1150 });
    const separator = named<HTMLDivElement>('[role="separator"]', 'Resize sidebar')!;
    const sidebar = document.querySelector<HTMLElement>('nav[aria-label="Main"]')!;
    expect(separator.getAttribute('aria-controls')).toBe(sidebar.id);
    expect(separator.getAttribute('aria-orientation')).toBe('vertical');
    expect(separator.getAttribute('aria-valuenow')).toBe('248');
    await waitFor(() => document.querySelector('aside'));

    separator.focus();
    press(separator, 'ArrowRight');
    expect(separator.getAttribute('aria-valuenow')).toBe('264');
    press(separator, 'End');
    press(separator, 'ArrowRight');
    expect(separator.getAttribute('aria-valuenow')).toBe(separator.getAttribute('aria-valuemax'));
    expect(sidebar.parentElement?.style.width).toBe('360px');
    await waitFor(() => document.querySelector('aside') === null);

    press(separator, 'Home');
    press(separator, 'ArrowLeft');
    expect(separator.getAttribute('aria-valuenow')).toBe(separator.getAttribute('aria-valuemin'));
    press(separator, 'ArrowRight');
    expect(localStorage.getItem('shell.sidebarWidth')).toBe('224');

    cleanup();
    await renderApp({ route: ELF_RUN });
    expect(named('[role="separator"]', 'Resize sidebar')?.getAttribute('aria-valuenow')).toBe(
      '224',
    );
  });

  it('captures the pointer and clamps the width during a drag', async () => {
    await renderApp({ route: '/' });
    const separator = named<HTMLDivElement>('[role="separator"]', 'Resize sidebar')!;
    const capture = vi.fn();
    separator.setPointerCapture = capture;
    const sendPointer = (type: string, clientX: number) => {
      act(() => {
        separator.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX, pointerId: 1 }));
      });
    };

    sendPointer('pointerdown', 244);
    expect(capture).toHaveBeenCalledWith(1);
    sendPointer('pointermove', 300);
    expect(separator.getAttribute('aria-valuenow')).toBe('304');
    sendPointer('pointermove', 100);
    expect(separator.getAttribute('aria-valuenow')).toBe('208');
    sendPointer('lostpointercapture', 100);
    sendPointer('pointermove', 250);
    expect(localStorage.getItem('shell.sidebarWidth')).toBe('208');
  });

  it('renders every registered extension in its place', async () => {
    const { router } = await renderApp({ route: '/', extensions: EXTENDED });
    const nav = document.querySelector('nav')!;
    const home = named<HTMLAnchorElement>('nav a', 'Home');
    expect(home?.getAttribute('aria-current')).toBe('page');
    expect(hasText('Projects', nav)).toBe(true);
    expect(named('nav button', 'Settings')).not.toBeNull();
    expect(named('header button', 'Probe')?.textContent).toBe('page');

    await router.navigate({
      to: '/sessions/$sessionId',
      params: { sessionId: workerBySlug('elf-run').summary.id },
    });
    await waitFor(() => named('header button', 'Probe')?.textContent.startsWith('session'));
    expect(named('header button', 'Probe')?.textContent).toBe(
      `session ${workerBySlug('elf-run').summary.id}`,
    );

    // One switch per side panel tab; the shown one is pressed, pressing it again closes the panel.
    const group = document.querySelector('[role="group"][aria-label="Side panel view"]')!;
    const names = Array.from(
      group.querySelectorAll('button'),
      (button) => button.getAttribute('aria-label')?.split(', ')[0],
    );
    expect(names).toEqual(EXTENDED.sidePanelTabs.map(({ label }) => label));
    expect(document.querySelector('[aria-label^="Example toolbar"]')).toBeNull();
    click(named<HTMLButtonElement>('button', 'Example, 3 new')!);
    const aside = await waitFor(() => document.querySelector('aside'));
    expect(aside.getAttribute('aria-label')).toBe('Example');
    expect(aside.textContent).toBe(`Example of ${workerBySlug('elf-run').summary.id}`);
    expect(named('button', 'Example, 3 new')?.getAttribute('aria-pressed')).toBe('true');
    expect(localStorage.getItem('shell.sidePanelTab')).toBe('"example"');
    // The shown tab's toolbar sits in the top bar while the panel is beside the chat.
    expect(
      document.querySelector('header [aria-label="Example toolbar (top-bar)"]'),
    ).not.toBeNull();
    click(named<HTMLButtonElement>('button', 'Example, 3 new')!);
    expect(document.querySelector('aside')).toBeNull();
    expect(document.querySelector('[aria-label^="Example toolbar"]')).toBeNull();
  });
});

describe('side panel width', () => {
  it('opens the panel as a sheet when the window is too narrow for both columns', async () => {
    // Saved as open: at 700px it must neither squeeze the chat nor open a dialog by itself.
    localStorage.setItem('shell.sidePanelOpen', 'true');
    await renderApp({ route: ELF_RUN, width: 700 });
    await waitFor(() => hasText('Le checker valide le flag.'));
    expect(document.querySelector('aside')).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    const info = named<HTMLButtonElement>('header button', 'Info')!;
    expect(info.getAttribute('aria-pressed')).toBe('false');
    info.focus();
    click(info);
    const sheet = await waitFor(() =>
      document.querySelector('[role="dialog"][aria-label="Session panel"]'),
    );
    expect(hasText('Session controls', sheet)).toBe(true);
    expect(info.getAttribute('aria-pressed')).toBe('true');
    press(focused()!, 'Escape');
    await waitFor(() => document.querySelector('[role="dialog"]') === null);
    expect(focused()).toBe(info);
    expect(localStorage.getItem('shell.sidePanelOpen')).toBe('true');
  });

  it('does not reopen the sheet by itself after the panel was inline', async () => {
    const { resize } = await renderApp({ route: ELF_RUN, width: 1000 });
    await waitFor(() => hasText('Le checker valide le flag.'));
    click(named<HTMLButtonElement>('header button', 'Info')!);
    await waitFor(() => document.querySelector('[role="dialog"][aria-label="Session panel"]'));

    // Wide enough for the panel beside the chat: the sheet goes away.
    resize(1440);
    await waitFor(() => document.querySelector('[role="dialog"]') === null);
    // Narrow again: the sheet stays closed until the user opens it.
    resize(1000);
    await settle();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(named('header button', 'Info')?.getAttribute('aria-pressed')).toBe('false');
  });

  it('keeps the panel inline when hiding the sidebar leaves room for the chat', async () => {
    localStorage.setItem('shell.sidePanelOpen', 'true');
    localStorage.setItem('shell.sidebarOpen', 'false');
    await renderApp({ route: ELF_RUN, width: 1000 });
    await waitFor(() => document.querySelector('aside'));
    click(named<HTMLButtonElement>('button', 'Show sidebar')!);
    // 1000px minus the 248px sidebar is too narrow for the chat and the panel.
    await waitFor(() => document.querySelector('aside') === null);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});

describe('phone layout', () => {
  it('does not reopen the drawer by itself after a wider layout', async () => {
    const { resize } = await renderApp({ route: '/', mobile: true });
    click(named<HTMLButtonElement>('button', 'Open navigation')!);
    await waitFor(() => document.querySelector('[role="dialog"][aria-label="Navigation"]'));
    resize(1440);
    await waitFor(() => document.querySelector('[role="dialog"]') === null);
    resize(390);
    await settle();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('closes the drawer when a task started from it opens its session', async () => {
    const { router } = await renderApp({ route: '/', mobile: true });
    click(named<HTMLButtonElement>('button', 'Open navigation')!);
    const drawer = await waitFor(() =>
      document.querySelector('[role="dialog"][aria-label="Navigation"]'),
    );
    click(named<HTMLButtonElement>('[aria-label="Navigation"] button', 'New task')!);
    const dialog = await waitFor(() =>
      Array.from(document.querySelectorAll('[role="dialog"]')).find((element) =>
        element.textContent.includes('Start task'),
      ),
    );
    typeInto(field<HTMLInputElement>('Name')!, 'Carte des pistes du traîneau');
    click(named<HTMLButtonElement>('button', 'Start task')!);
    await waitFor(() => router.state.location.pathname === `/sessions/${CREATED_SESSION_ID}`);
    await waitFor(() => !drawer.isConnected && !dialog.isConnected);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('turns the sidebar into a drawer that traps focus, closes on Escape and on navigation', async () => {
    localStorage.setItem('shell.sidebarOpen', 'false');
    const { router } = await renderApp({ route: '/', mobile: true });
    expect(document.querySelector('nav')).toBeNull();
    // The home page lists the sessions instead.
    expect(hasText('Sessions', document.querySelector('main')!)).toBe(true);

    const open = named<HTMLButtonElement>('button', 'Open navigation')!;
    open.focus();
    click(open);
    const drawer = await waitFor(() =>
      document.querySelector('[role="dialog"][aria-label="Navigation"]'),
    );
    expect(drawer.getAttribute('aria-modal')).toBe('true');
    expect(drawer.querySelector('nav[aria-label="Main"]')).not.toBeNull();
    expect(document.querySelector('[role="separator"]')).toBeNull();
    expect(drawer.contains(focused())).toBe(true);
    press(focused()!, 'Escape');
    await waitFor(() => document.querySelector('[role="dialog"]') === null);
    expect(focused()).toBe(open);

    click(open);
    // elf-run is cctf-2's oldest session: past the first six rows.
    click(await waitFor(() => named<HTMLButtonElement>('[role="dialog"] button', 'Show 3 more')));
    const link = await waitFor(() =>
      Array.from(document.querySelectorAll<HTMLAnchorElement>('[role="dialog"] a')).find((a) =>
        a.textContent.includes('(elf-run)'),
      ),
    );
    click(link);
    await waitFor(() => router.state.location.pathname === ELF_RUN);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('compacts the session top bar and opens the side panel as a sheet', async () => {
    await renderApp({ route: ELF_RUN, mobile: true });
    await waitFor(() => hasText('Le checker valide le flag.'));
    expect(document.querySelector('aside')).toBeNull();
    expect(named<HTMLAnchorElement>('header a', 'Back to sessions')?.getAttribute('href')).toBe(
      '/',
    );
    const header = document.querySelector('header')!;
    expect(hasText("OSINT easy : footing de l'elfe en GPX (elf-run)", header)).toBe(true);
    expect(hasText('Working', header)).toBe(true);

    const toggle = named<HTMLButtonElement>('button', 'Show the session panel')!;
    click(toggle);
    const sheet = await waitFor(() =>
      document.querySelector('[role="dialog"][aria-label="Session panel"]'),
    );
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const tab = sheet.querySelector('[role="tab"]')!;
    expect(tab.textContent).toBe('Info');
    expect(tab.getAttribute('aria-selected')).toBe('true');
    expect(hasText('Session controls', sheet)).toBe(true);
    click(named<HTMLButtonElement>('[role="dialog"] button', 'Close')!);
    await waitFor(() => document.querySelector('[role="dialog"]') === null);
    expect(focused()).toBe(toggle);
  });
});
