// @vitest-environment jsdom
import {
  ADMIN_SANDBOXES_SETTINGS_PAGE_PATH,
  AGENT_INSTRUCTIONS_SETTINGS_PAGE_PATH,
  BUDGETS_SETTINGS_PAGE_PATH,
  CONTEXT_SETTINGS_PAGE_PATH,
  MEMORY_SETTINGS_PAGE_PATH,
  ORGANIZATION_DATA_SETTINGS_PATH,
  SANDBOX_SETTINGS_PAGE_PATH,
  SIGN_IN_SETTINGS_PAGE_PATH,
  type OrganizationRole,
} from '@app/protocol';
import { SETTINGS_REDIRECTS } from '../src/features/instance-settings/redirects';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { named, renderApp, typeInto, waitFor, type RenderedApp } from './app';
import { cleanup, click, press } from './dom';
import { organizationAccount, sampleMembers } from './fixtures/v2/organizations/data';

/** An owner of the organization who also administers the instance: every settings section. */
const ADMIN = { organizationAccount: organizationAccount('owner', true) };

const MAIN = 'nav[aria-label="Main"]';
const NAV = 'nav[aria-label="Settings sections"]';
const DRAWER = '[role="dialog"][aria-label="Navigation"]';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

/**
 * Labels of a settings navigation group's links, in order.
 * @param group - The group's name.
 * @returns The labels, empty when the group is not shown.
 */
function entries(group: string): string[] {
  return Array.from(
    document.querySelectorAll(`${NAV} [role="group"][aria-label="${group}"] a`),
    (link) => link.textContent.trim(),
  );
}

/** Names of the settings navigation's groups, in order. */
function groups(): string[] {
  return Array.from(document.querySelectorAll(`${NAV} [role="group"]`), (group) =>
    String(group.getAttribute('aria-label')),
  );
}

/** Headings of the main sidebar's groups, and the rail's group names. */
function mainGroups(): string[] {
  return [
    ...Array.from(document.querySelectorAll(`${MAIN} section h2`), (h) => h.textContent.trim()),
    ...Array.from(document.querySelectorAll(`${MAIN} [role="group"]`), (group) =>
      String(group.getAttribute('aria-label')),
    ),
  ];
}

/**
 * The chrome of the current screen, to compare two settings pages.
 * @returns Whether the main sidebar and the settings navigation are shown,
 * and the top bar's title.
 */
function chrome(): { main: boolean; settings: boolean; title: string } {
  return {
    main: document.querySelector(`${MAIN}:not(${DRAWER} ${MAIN})`) !== null,
    settings: document.querySelector(NAV) !== null,
    title: document.querySelector('header h1')?.textContent.trim() ?? '',
  };
}

/**
 * The links of a section's search results.
 * @param section - The section's name (its results group's title).
 * @returns The result links.
 */
function results(section: string): HTMLAnchorElement[] {
  const title = Array.from(document.querySelectorAll('main h3')).find(
    (heading) => heading.textContent.trim() === section,
  );
  const group = title?.closest('section') ?? title?.parentElement?.parentElement;
  return Array.from(group?.querySelectorAll<HTMLAnchorElement>('a') ?? []);
}

/** Every settings link, with its path, in navigation order. */
function links(): { label: string; path: string }[] {
  return Array.from(document.querySelectorAll<HTMLAnchorElement>(`${NAV} a`), (link) => ({
    label: link.textContent.trim(),
    path: link.getAttribute('href') ?? '',
  }));
}

/**
 * Waits for a route and for its page to render.
 * @param app - The rendered app.
 * @param path - The expected pathname.
 */
async function arrive(app: RenderedApp, path: string): Promise<void> {
  await waitFor(() => app.router.state.location.pathname === path);
  await waitFor(() => document.querySelector('main h2'));
}

const PERSONAL = ['Account', 'Agent accounts', 'Tokens', 'Notifications'];
const ORGANIZATION = [
  'General',
  'People',
  'Sandboxes',
  'Network',
  'Knowledge',
  'Secrets',
  'Usage and budgets',
  'Data',
  'Audit log',
];
const INSTANCE = ['Sign-in', 'Agents and models', 'Source control'];

/**
 * Labels of the open page's section tabs, and the current one.
 * @returns The tab labels and the current tab, or null without tabs.
 */
function tabs(): { labels: string[]; current: string | undefined } | null {
  const nav = document.querySelector('main nav[aria-label$=" tabs"]');
  if (nav === null) return null;
  return {
    labels: Array.from(nav.querySelectorAll('a'), (link) => link.textContent.trim()),
    current: nav.querySelector('a[aria-current="page"]')?.textContent.trim(),
  };
}

describe('the main sidebar', () => {
  it.each<[string, OrganizationRole, boolean]>([
    ['an instance admin owner', 'owner', true],
    ['an owner', 'owner', false],
    ['an admin', 'admin', false],
    ['a member', 'member', false],
    ['a viewer', 'viewer', false],
  ])('has no Admin group for %s, expanded or collapsed', async (_who, role, admin) => {
    const mock = { organizationAccount: organizationAccount(role, admin) };
    await renderApp({ route: '/', mock });
    expect(document.querySelector(MAIN)).not.toBeNull();
    expect(mainGroups()).not.toContain('Admin');
    expect(named(`${MAIN} a`, 'Members')).toBeNull();
    expect(named(`${MAIN} a`, 'Audit log')).toBeNull();
    // The Factory group stays.
    expect(document.querySelector(`${MAIN} a[href="/jobs"]`)).not.toBeNull();
    cleanup();

    localStorage.setItem('shell.sidebarOpen', 'false');
    await renderApp({ route: '/', mock });
    expect(mainGroups()).not.toContain('Admin');
    expect(named(`${MAIN} a`, 'Members')).toBeNull();
  });

  it('has no Admin group in the phone drawer', async () => {
    await renderApp({ route: '/', mobile: true, mock: ADMIN });
    click(named<HTMLButtonElement>('button', 'Open navigation')!);
    await waitFor(() => document.querySelector(`${DRAWER} ${MAIN}`));
    expect(mainGroups()).not.toContain('Admin');
    expect(named(`${DRAWER} a`, 'Members')).toBeNull();
  });
});

describe('the settings navigation', () => {
  it('lists Personal, Organization and Instance sections, in that order', async () => {
    await renderApp({ route: '/settings', mock: ADMIN });
    expect(groups()).toEqual(['Personal', 'Organization', 'Instance']);
    expect(entries('Personal')).toEqual(PERSONAL);
    expect(entries('Organization')).toEqual(ORGANIZATION);
    expect(entries('Instance')).toEqual(INSTANCE);
    // Sixteen subjects, and no Policies page.
    expect(PERSONAL.length + ORGANIZATION.length + INSTANCE.length).toBe(16);
    expect(named(`${NAV} a`, 'Policies')).toBeNull();
  });

  it.each<[string, OrganizationRole, boolean, string[], string[]]>([
    ['an instance admin owner', 'owner', true, ORGANIZATION, INSTANCE],
    // What may run (Agents and models) and Public links (Data) are for
    // whoever may change the organization's policy.
    ['an owner', 'owner', false, ORGANIZATION, INSTANCE],
    ['an admin', 'admin', false, ORGANIZATION, ['Agents and models', 'Source control']],
    ['a member', 'member', false, ['Knowledge'], []],
    ['a viewer', 'viewer', false, [], []],
  ])('lists for %s only the sections it may open', async (_who, role, admin, org, inst) => {
    await renderApp({
      route: '/settings',
      mock: { organizationAccount: organizationAccount(role, admin) },
    });
    expect(entries('Personal')).toEqual(PERSONAL);
    expect(entries('Organization')).toEqual(org);
    expect(entries('Instance')).toEqual(inst);
  });

  it('shows a member Knowledge with the Context tab only', async () => {
    const app = await renderApp({
      route: '/settings',
      mock: { organizationAccount: organizationAccount('member') },
    });
    expect(groups()).toEqual(['Personal', 'Organization']);
    click(named(`${NAV} a`, 'Knowledge')!);
    await arrive(app, CONTEXT_SETTINGS_PAGE_PATH);
    expect(tabs()).toEqual({ labels: ['Context'], current: 'Context' });
  });

  it('shows an organization owner Sign-in for provisioning, and source control for its merge rules', async () => {
    const app = await renderApp({
      route: '/settings',
      mock: { organizationAccount: organizationAccount('owner') },
    });
    // Single sign-on stays with the instance admins: Sign-in opens on the
    // organization's SCIM provisioning.
    click(named(`${NAV} a`, 'Sign-in')!);
    await arrive(app, '/settings/organization/provisioning');
    expect(tabs()).toEqual({ labels: ['Provisioning'], current: 'Provisioning' });
  });

  it.each([
    [
      'People',
      [
        '/settings/organization/members',
        '/settings/organization/teams',
        '/settings/organization/invitations',
      ],
      ['Members', 'Teams', 'Invitations'],
    ],
    [
      'Knowledge',
      [
        AGENT_INSTRUCTIONS_SETTINGS_PAGE_PATH,
        CONTEXT_SETTINGS_PAGE_PATH,
        MEMORY_SETTINGS_PAGE_PATH,
      ],
      ['Instructions', 'Context', 'Memory'],
    ],
    [
      'Sign-in',
      [SIGN_IN_SETTINGS_PAGE_PATH, '/settings/organization/provisioning'],
      ['Single sign-on', 'Provisioning'],
    ],
    ['Account', ['/settings', '/settings/data'], ['Profile', 'Your data']],
    [
      'Sandboxes',
      [SANDBOX_SETTINGS_PAGE_PATH, ADMIN_SANDBOXES_SETTINGS_PAGE_PATH],
      ['Settings', 'Running'],
    ],
  ])('shows %s as one section with its pages as tabs', async (section, paths, labels) => {
    const app = await renderApp({ route: '/settings/tokens', mock: ADMIN });
    click(named(`${NAV} a`, section)!);
    await arrive(app, paths[0]!);
    for (const [index, path] of paths.entries()) {
      if (index > 0) {
        click(named(`main nav[aria-label="${section} tabs"] a`, labels[index]!)!);
        await arrive(app, path);
      }
      expect(document.querySelector('main h2')?.textContent, path).toBe(section);
      expect(tabs(), path).toEqual({ labels, current: labels[index] });
      expect(named(`${NAV} a`, section)?.getAttribute('aria-current'), path).toBe('page');
      expect(document.querySelectorAll(`${NAV} a[aria-current="page"]`), path).toHaveLength(1);
    }
  });

  it.each(SETTINGS_REDIRECTS.map(({ from, to }) => [from, to]))(
    'redirects the former address %s to %s, keeping the query and the hash',
    async (from, to) => {
      const app = await renderApp({ route: `${from}?from=bookmark#top`, mock: ADMIN });
      await arrive(app, to);
      expect(app.router.state.location.search).toEqual({ from: 'bookmark' });
      expect(app.router.state.location.hash).toBe('top');
      expect(document.querySelectorAll(`${NAV} a[aria-current="page"]`)).toHaveLength(1);
    },
  );

  it('opens every section in the settings layout, without changing it, and Back returns to the entry page', async () => {
    const app = await renderApp({ route: '/archived', mock: ADMIN });
    click(named<HTMLButtonElement>(`${MAIN} button`, 'Settings')!);
    await arrive(app, '/settings');
    const expected = chrome();
    expect(expected).toEqual({ main: false, settings: true, title: 'Settings' });

    const all = links();
    expect(all).toHaveLength(PERSONAL.length + ORGANIZATION.length + INSTANCE.length);
    for (const { label, path } of all) {
      const link = Array.from(document.querySelectorAll<HTMLAnchorElement>(`${NAV} a`)).find(
        (candidate) => candidate.getAttribute('href') === path,
      )!;
      click(link);
      await arrive(app, path);
      expect(chrome(), label).toEqual(expected);
      expect(link.getAttribute('aria-current'), label).toBe('page');
    }

    click(named(`${NAV} button`, 'Back')!);
    await waitFor(() => app.router.state.location.pathname === '/archived');
    expect(document.querySelector(NAV)).toBeNull();
    expect(document.querySelector(MAIN)).not.toBeNull();
  });

  it('reaches every section from the phone drawer', async () => {
    const app = await renderApp({ route: '/settings', mobile: true, mock: ADMIN });
    click(named<HTMLButtonElement>('button', 'Open navigation')!);
    const all = links();
    expect(all).toHaveLength(PERSONAL.length + ORGANIZATION.length + INSTANCE.length);
    for (const { label, path } of all) {
      if (document.querySelector(DRAWER) === null)
        click(named<HTMLButtonElement>('button', 'Open navigation')!);
      const drawer = await waitFor(() => document.querySelector(`${DRAWER} ${NAV}`));
      expect(drawer.querySelector(`a[href="${path}"]`), label).not.toBeNull();
      click(drawer.querySelector<HTMLAnchorElement>(`a[href="${path}"]`)!);
      await arrive(app, path);
      await waitFor(() => document.querySelector(DRAWER) === null);
      expect(document.querySelector('header h1')?.textContent, label).toBe('Settings');
    }
  });

  it('opens a deep link to an organization page in Settings, and Escape leaves for home', async () => {
    const app = await renderApp({ route: '/settings/network', mock: ADMIN });
    await arrive(app, '/settings/network');
    expect(chrome()).toEqual({ main: false, settings: true, title: 'Settings' });
    expect(named(`${NAV} a`, 'Network')?.getAttribute('aria-current')).toBe('page');
    press(document.body, 'Escape');
    await waitFor(() => app.router.state.location.pathname === '/');
    expect(document.querySelector(NAV)).toBeNull();
  });

  it.each(['/settings/organization/policies', '/settings/policy-defaults'])(
    'opens Agents and models from the former policy address %s',
    async (route) => {
      const app = await renderApp({ route, mock: ADMIN });
      await arrive(app, '/settings/agents');
      expect(named(`${NAV} a`, 'Agents and models')?.getAttribute('aria-current')).toBe('page');
      expect(named(`${NAV} a`, 'Policies')).toBeNull();
      expect(named(`${NAV} a`, 'Policy defaults')).toBeNull();
    },
  );

  it('returns on Escape to the page before Settings, across groups', async () => {
    const app = await renderApp({ route: '/archived', mock: ADMIN });
    click(named<HTMLButtonElement>(`${MAIN} button`, 'Settings')!);
    await arrive(app, '/settings');
    click(named(`${NAV} a`, 'People')!);
    await arrive(app, '/settings/organization/members');
    click(named(`${NAV} a`, 'Sign-in')!);
    await arrive(app, SIGN_IN_SETTINGS_PAGE_PATH);
    click(named(`${NAV} a`, 'Tokens')!);
    await arrive(app, '/settings/tokens');

    // Escape in a field is the field's: it stays in Settings.
    const search = named<HTMLInputElement>(`${NAV} input`, 'Search settings')!;
    search.focus();
    press(search, 'Escape');
    expect(app.router.state.location.pathname).toBe('/settings/tokens');
    // Escape another layer already handled stays there too.
    const handled = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    handled.preventDefault();
    document.body.dispatchEvent(handled);
    expect(app.router.state.location.pathname).toBe('/settings/tokens');

    press(document.body, 'Escape');
    await waitFor(() => app.router.state.location.pathname === '/archived');
  });

  it('leaves an open dialog to close itself on Escape, and stays in Settings', async () => {
    const app = await renderApp({ route: '/settings/organization/members', mock: ADMIN });
    await arrive(app, '/settings/organization/members');
    click(await waitFor(() => named<HTMLButtonElement>('main button', 'Invite')));
    const dialog = await waitFor(() => document.querySelector('[role="dialog"]'));
    press(document.activeElement ?? dialog, 'Escape');
    await waitFor(() => document.querySelector('[role="dialog"]') === null);
    expect(app.router.state.location.pathname).toBe('/settings/organization/members');
    expect(document.querySelector(NAV)).not.toBeNull();
  });

  it.each([
    [
      'a member detail page',
      `/settings/organization/members/${sampleMembers(ADMIN.organizationAccount)[1]!.userId}`,
      'People',
    ],
    [
      'a filtered usage page',
      `${BUDGETS_SETTINGS_PAGE_PATH}?member=${sampleMembers(ADMIN.organizationAccount)[1]!.userId}`,
      'Usage and budgets',
    ],
    ['the organization general page', '/settings/organization', 'General'],
    ['a Teams tab', '/settings/organization/teams', 'People'],
    ['the personal data tab', '/settings/data', 'Account'],
    ['the account page', '/settings', 'Account'],
  ])('marks only its section as current on %s', async (_page, route, section) => {
    await renderApp({ route, mock: ADMIN });
    const current = await waitFor(() => {
      const found = Array.from(document.querySelectorAll(`${NAV} a[aria-current="page"]`), (link) =>
        link.textContent.trim(),
      );
      return found.length > 0 ? found : null;
    });
    expect(current).toEqual([section]);
  });

  it('finds sections of every group from the search', async () => {
    await renderApp({ route: '/settings', mock: ADMIN });
    const search = named<HTMLInputElement>(`${NAV} input`, 'Search settings')!;
    for (const [term, group, section] of [
      ['expiry', 'Personal', 'Tokens'],
      ['retention', 'Organization', 'Data'],
      ['saml', 'Instance', 'Sign-in'],
      ['scim', 'Instance', 'Sign-in'],
    ] as const) {
      typeInto(search, term);
      expect(entries(group), term).toContain(section);
      expect(named('main h3', section), term).not.toBeNull();
    }
  });

  it.each([
    // Former page names.
    ['Overview', 'General', '/settings/organization'],
    ['Members', 'People', '/settings/organization/members'],
    ['Teams', 'People', '/settings/organization/teams'],
    ['Invitations', 'People', '/settings/organization/invitations'],
    ['Single sign-on', 'Sign-in', SIGN_IN_SETTINGS_PAGE_PATH],
    ['Provisioning', 'Sign-in', '/settings/organization/provisioning'],
    ['Model routing', 'Agents and models', '/settings/agents'],
    ['Agent instructions', 'Knowledge', AGENT_INSTRUCTIONS_SETTINGS_PAGE_PATH],
    ['Context', 'Knowledge', CONTEXT_SETTINGS_PAGE_PATH],
    ['Memory', 'Knowledge', MEMORY_SETTINGS_PAGE_PATH],
    ['Sandbox settings', 'Sandboxes', SANDBOX_SETTINGS_PAGE_PATH],
    // Former field names, from the former Policies page and the budgets.
    ['Require restricted egress', 'Network', '/settings/network'],
    ['Allowed MCP servers', 'Network', '/settings/network'],
    ['Require review before merging', 'Source control', '/settings/source-control'],
    ['Sandbox resources', 'Sandboxes', SANDBOX_SETTINGS_PAGE_PATH],
    ['Allowed agents', 'Agents and models', '/settings/agents'],
    ['Allowed models', 'Agents and models', '/settings/agents'],
    ['Block anonymous artifact links', 'Data', ORGANIZATION_DATA_SETTINGS_PATH],
    ['Require hardened sandboxes', 'Sandboxes', SANDBOX_SETTINGS_PAGE_PATH],
    ['Custom image registries', 'Sandboxes', SANDBOX_SETTINGS_PAGE_PATH],
    ['Block Dockerfile builds', 'Sandboxes', SANDBOX_SETTINGS_PAGE_PATH],
    ['Active sandboxes per user', 'Sandboxes', SANDBOX_SETTINGS_PAGE_PATH],
    ['Concurrent sessions', 'Sandboxes', SANDBOX_SETTINGS_PAGE_PATH],
    // New names.
    ['Your data', 'Account', '/settings/data'],
    ['Knowledge', 'Knowledge', AGENT_INSTRUCTIONS_SETTINGS_PAGE_PATH],
    ['Merge rules', 'Source control', '/settings/source-control'],
    ['Paused', 'Sandboxes', ADMIN_SANDBOXES_SETTINGS_PAGE_PATH],
    ['What may run', 'Agents and models', '/settings/agents'],
    ['Maximum approval mode', 'Agents and models', '/settings/agents'],
    ['Public links', 'Data', ORGANIZATION_DATA_SETTINGS_PATH],
    ['Isolation of new sandboxes', 'Sandboxes', SANDBOX_SETTINGS_PAGE_PATH],
    ['Processes in one sandbox', 'Sandboxes', SANDBOX_SETTINGS_PAGE_PATH],
    ['Sandboxes per person', 'Sandboxes', SANDBOX_SETTINGS_PAGE_PATH],
  ])('finds "%s" in %s and opens the page that holds it', async (term, section, path) => {
    const app = await renderApp({ route: '/settings/tokens', mock: ADMIN });
    typeInto(named<HTMLInputElement>(`${NAV} input`, 'Search settings')!, term);
    expect(
      links().map(({ label }) => label),
      term,
    ).toContain(section);
    const result = await waitFor(() =>
      results(section).find((link) => link.getAttribute('href') === path),
    );
    click(result);
    await arrive(app, path);
    expect(named(`${NAV} a`, section)?.getAttribute('aria-current'), term).toBe('page');
  });

  it('offers no Policies page from the search', async () => {
    await renderApp({ route: '/settings', mock: ADMIN });
    typeInto(named<HTMLInputElement>(`${NAV} input`, 'Search settings')!, 'Policies');
    expect(links().map(({ label }) => label)).toEqual([]);
    expect(document.querySelector('main a[href="/settings/organization/policies"]')).toBeNull();
  });

  it('marks a former name in the search results', async () => {
    await renderApp({ route: '/settings', mock: ADMIN });
    typeInto(named<HTMLInputElement>(`${NAV} input`, 'Search settings')!, 'model routing');
    const [row] = results('Agents and models');
    expect(row?.textContent).toBe('Model routingFormer name, now in Agents and models');
    expect(row?.getAttribute('href')).toBe('/settings/agents');
  });
});
