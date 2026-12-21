// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  hasText,
  named,
  renderApp,
  settle,
  typeInto,
  waitFor,
  type RenderAppOptions,
} from '../../../test/app';
import { cleanup, click, focused, press } from '../../../test/dom';
import { organizationAccount, team } from '../../../test/fixtures/v2/organizations/data.ts';
import { settingsUrl } from '../../../test/fixtures/v2/project-settings/data.ts';
import { settingsServer } from '../../../test/fixtures/v2/project-settings/server.ts';
import { error } from '../../../test/fixtures/v2/responses.ts';
import { project } from '../../../test/fixtures/v2/shared/project.ts';
import { tabbableElements } from '../../ui/focus';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

/**
 * Renders the app with a stateful project server.
 *
 * @param options - Route and other options.
 * @returns The app and the server.
 */
async function open(options: RenderAppOptions) {
  const server = settingsServer();
  const app = await renderApp({
    respond: server.respond,
    ...options,
    mock: { ...options.mock, sampleProject: server.project() },
  });
  return { ...app, server };
}

/**
 * The settings dialog.
 *
 * @returns The dialog, or null when closed.
 */
function dialog(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[role="dialog"][aria-label="Project settings"]');
}

/**
 * The tab title of the dialog.
 *
 * @returns Its text.
 */
function title(): string {
  return dialog()?.querySelector('h2')?.textContent ?? '';
}

/**
 * A navigation link of the dialog.
 *
 * @param label - Tab name.
 * @returns The link.
 */
function navLink(label: string): HTMLAnchorElement {
  const link = Array.from(
    dialog()?.querySelectorAll<HTMLAnchorElement>(
      'nav[aria-label="Project settings sections"] a',
    ) ?? [],
  ).find((candidate) => candidate.textContent.trim() === label);
  if (link === undefined) throw new Error(`No settings link "${label}"`);
  return link;
}

describe('project settings modal', () => {
  it('opens from the project menu, and Escape gives focus back to the menu button', async () => {
    const app = await open({ route: '/' });
    expect(named('button', 'Project settings')).toBeNull();
    const trigger = named<HTMLButtonElement>('button', 'cctf-2 actions');
    click(trigger!);
    const entry = await waitFor(() =>
      Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
        (item) => item.textContent.trim() === 'Project settings',
      ),
    );
    click(entry);
    await waitFor(() => dialog() !== null && title() === 'General');
    expect(app.router.state.location.search).toMatchObject({ settings: project.id });
    expect(focused()).toBe(navLink('General'));
    expect(navLink('General').getAttribute('aria-current')).toBe('page');

    press(focused()!, 'Escape');
    await waitFor(() => dialog() === null);
    expect(app.router.state.location.search).not.toHaveProperty('settings');
    expect(focused()).toBe(trigger);
  });

  it('opens the read-only settings view from the project menu for a viewer', async () => {
    const server = settingsServer({ ...project, organizationId: team.id });
    await renderApp({
      route: '/',
      respond: server.respond,
      mock: { organizationAccount: organizationAccount('viewer'), sampleProject: server.project() },
    });
    click(await waitFor(() => named<HTMLButtonElement>('button', 'cctf-2 actions')));
    expect(named('[role="menuitem"]', 'Archive project')).toBeNull();
    click(named('[role="menuitem"]', 'Project settings')!);

    const settings = await waitFor(dialog);
    await waitFor(() => hasText('Admin access or higher is required.', settings));
    expect(hasText(project.name, settings)).toBe(true);
    expect(hasText(project.repoUrl, settings)).toBe(true);
    expect(named('button', 'Rename project')).toBeNull();
  });

  it('gives each tab a URL, so a link or a reload opens it', async () => {
    const app = await open({ route: settingsUrl('sandbox', '/') });
    await waitFor(() => title() === 'Sandbox');
    expect(navLink('Agents').getAttribute('href')).toBe(
      `/?settings=${project.id}&settingsTab=agents`,
    );
    click(navLink('Agents'));
    await waitFor(() => title() === 'Agents');
    expect(app.router.state.location.search).toMatchObject({
      settings: project.id,
      settingsTab: 'agents',
    });
    // Without a history entry of its own, closing drops the parameters.
    click(named<HTMLButtonElement>('button', 'Close settings')!);
    await waitFor(() => dialog() === null);
    expect(app.router.state.location.pathname).toBe('/');
  });

  it('keeps Tab and Shift+Tab inside the dialog', async () => {
    await open({ route: settingsUrl('general', '/') });
    await waitFor(() => title() === 'General');
    const surface = dialog()!;
    const elements = tabbableElements(surface);
    elements.at(-1)!.focus();
    press(focused()!, 'Tab');
    expect(focused()).toBe(elements[0]);
    press(focused()!, 'Tab', { shiftKey: true });
    expect(focused()).toBe(elements.at(-1));
  });

  it('asks before closing or leaving a tab with unsaved changes', async () => {
    await open({ route: settingsUrl('general', '/') });
    await waitFor(() => title() === 'General');
    click(named<HTMLButtonElement>('button', 'Rename project')!);
    const input = await waitFor(() => dialog()?.querySelector<HTMLInputElement>('form input'));
    typeInto(input, 'cctf-3');

    click(named<HTMLButtonElement>('button', 'Close settings')!);
    await waitFor(() => hasText('Discard unsaved changes?'));
    expect(hasText('Your changes to the project name are not saved.')).toBe(true);
    click(named<HTMLButtonElement>('button', 'Keep editing')!);
    await waitFor(() => !hasText('Discard unsaved changes?'));
    expect(dialog()).not.toBeNull();
    expect(dialog()?.querySelector<HTMLInputElement>('form input')?.value).toBe('cctf-3');

    click(navLink('Sandbox'));
    await waitFor(() => hasText('Discard unsaved changes?'));
    click(named<HTMLButtonElement>('button', 'Discard changes')!);
    await waitFor(() => title() === 'Sandbox');
  });

  it('closes at once when nothing is pending, and Escape in an editor only cancels it', async () => {
    await open({ route: settingsUrl('general', '/') });
    await waitFor(() => title() === 'General');
    click(named<HTMLButtonElement>('button', 'Rename project')!);
    const input = await waitFor(() => dialog()?.querySelector<HTMLInputElement>('form input'));
    press(input, 'Escape');
    expect(dialog()).not.toBeNull();
    expect(focused()).toBe(named('button', 'Rename project'));
    press(focused()!, 'Escape');
    await waitFor(() => dialog() === null);
  });

  it('is a full-screen page on phones, the navigation first', async () => {
    await open({ route: settingsUrl(undefined, '/'), mobile: true });
    await waitFor(() => dialog() !== null);
    expect(dialog()?.querySelector('h2')?.textContent).toBe('Project settings');
    expect(hasText('cctf-2', dialog()!)).toBe(true);
    click(navLink('Agents'));
    await waitFor(() => title() === 'Agents');
    expect(focused()?.textContent).toBe('Agents');
    click(named<HTMLButtonElement>('button', 'All settings')!);
    await waitFor(() => title() === 'Project settings');
    expect(focused()).toBe(navLink('Agents'));
  });

  it.each(['project menu', 'link'])(
    'keeps a General draft on resize after opening from the %s',
    async (entry) => {
      const page = `/projects/${project.id}/board`;
      const app = await open({ route: entry === 'link' ? settingsUrl(undefined, page) : page });
      if (entry === 'project menu') {
        click(await waitFor(() => named<HTMLButtonElement>('button', 'cctf-2 actions')));
        click(await waitFor(() => named('[role="menuitem"]', 'Project settings')));
      }
      await waitFor(() => title() === 'General');
      click(named<HTMLButtonElement>('button', 'Rename project')!);
      const input = await waitFor(() => dialog()?.querySelector<HTMLInputElement>('form input'));
      typeInto(input, 'cctf-3');
      app.resize(390);
      await settle();
      expect(title()).toBe('General');
      expect(dialog()?.querySelector<HTMLInputElement>('form input')?.value).toBe('cctf-3');
      click(named<HTMLButtonElement>('button', 'All settings')!);
      await waitFor(() => hasText('Discard unsaved changes?'));
    },
  );

  it('says when the project does not exist', async () => {
    await renderApp({
      route: settingsUrl('general', '/'),
      respond: ({ method, pathname }) =>
        method === 'GET' && pathname === `/api/projects/${project.id}`
          ? error(404, 'Not Found', 'No such project')
          : undefined,
    });
    await waitFor(() => hasText('This project does not exist.'));
  });
});

/** The part of a rendered app {@link writtenTab} reads. */
interface RoutedApp {
  /** The app's router. */
  router: { state: { location: { search: object } } };
}

/**
 * The `settingsTab` parameter of the current URL.
 *
 * @param app - The rendered app.
 * @returns The parameter.
 */
function writtenTab(app: RoutedApp): unknown {
  return (app.router.state.location.search as Readonly<Record<string, unknown>>).settingsTab;
}

describe('project settings tabs (ST9: twelve tabs regrouped into eight)', () => {
  it('lists eight tabs with plain names', async () => {
    await open({ route: settingsUrl('general', '/') });
    await waitFor(() => title() === 'General');
    const names = Array.from(
      dialog()!.querySelectorAll('nav[aria-label="Project settings sections"] a'),
      (link) => link.textContent.trim(),
    );
    expect(names).toEqual([
      'General',
      'Repositories',
      'Access',
      'Agents',
      'Sandbox',
      'Environment',
      'Memory',
      'Integrations',
    ]);
  });

  it.each([
    ['scripts', 'sandbox', 'Sandbox'],
    ['mcp', 'agents', 'Agents'],
    ['cues', 'agents', 'Agents'],
    ['notifications', 'integrations', 'Integrations'],
    ['issue-tracker', 'integrations', 'Integrations'],
    ['webhooks', 'integrations', 'Integrations'],
  ] as const)('opens an old %s link on the tab that now holds it (%s)', async (old, tab, label) => {
    const app = await open({ route: `/?settings=${project.id}&settingsTab=${old}` });
    await waitFor(() => title() === label);
    expect(navLink(label).getAttribute('aria-current')).toBe('page');
    await waitFor(() => writtenTab(app) === tab);
    expect(app.router.state.location.search).toMatchObject({ settings: project.id });
  });

  it('opens an old link on the tab that holds it on phones too', async () => {
    const app = await open({
      route: `/?settings=${project.id}&settingsTab=cues`,
      mobile: true,
    });
    await waitFor(() => title() === 'Agents');
    await waitFor(() => writtenTab(app) === 'agents');
  });

  it.each([
    [
      'general',
      'General',
      ['Project name', 'Repository', "Use the repository owner's avatar", 'Session prefix'],
    ],
    [
      'repositories',
      'Repositories',
      ['Default branch', 'Auto review PRs', 'Default merge method', 'Approvals to merge'],
    ],
    ['agents', 'Agents', ['MCP servers', 'No MCP servers configured.', 'Cues']],
    [
      'sandbox',
      'Sandbox',
      [
        'Sandbox image',
        'Image source',
        'A new sandbox starts with',
        'An agent may grow it without asking, up to',
        "With a person's approval, up to",
        'Disk (GiB)',
        'Processes (PIDs)',
        'Stop idle sandboxes',
        'Extra egress hosts',
        'Share the orchestrator sandbox',
        'Agent execution',
        'Setup and cleanup scripts',
      ],
    ],
    ['memory', 'Memory', ['Agent memory']],
    ['integrations', 'Integrations', ['Issue tracker', 'Chat notifications', 'Outgoing webhooks']],
  ] as const)('keeps every setting of the %s tab reachable', async (tab, label, texts) => {
    await open({ route: settingsUrl(tab, '/') });
    await waitFor(() => title() === label);
    for (const text of texts) await waitFor(() => hasText(text, dialog()!));
  });
});
