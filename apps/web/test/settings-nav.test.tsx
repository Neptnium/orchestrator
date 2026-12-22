// @vitest-environment jsdom
import { BUDGETS_SETTINGS_PAGE_PATH, type OrganizationRole } from '@app/protocol';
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

const ORGANIZATION = [
  'Overview',
  'Members',
  'Teams',
  'Invitations',
  'Sign-in',
  'Agents and models',
  'Policies',
  'Network',
  'Usage and budgets',
  'Sandboxes',
  'Sandbox settings',
  'Memory',
  'Context',
  'Agent instructions',
  'Secrets',
  'Audit log',
  'Data',
];
const INSTANCE = ['Source control', 'Single sign-on', 'Provisioning', 'Model routing'];
/** Organization entries that change the instance: an instance admin's only. */
const INSTANCE_ADMIN_ONLY = new Set(['Sign-in', 'Agents and models']);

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
    expect(entries('Personal')).toEqual([
      'Account',
      'Agent accounts',
      'Tokens',
      'Notifications',
      'Data',
    ]);
    expect(entries('Organization')).toEqual(ORGANIZATION);
    expect(entries('Instance')).toEqual(INSTANCE);
  });

  it('hides the sections a member may not open', async () => {
    await renderApp({
      route: '/settings',
      mock: { organizationAccount: organizationAccount('member') },
    });
    expect(groups()).toEqual(['Personal', 'Organization']);
    expect(entries('Organization')).toEqual(['Context']);
  });

  it('shows an organization owner source control, for its merge rules, and provisioning', async () => {
    await renderApp({
      route: '/settings',
      mock: { organizationAccount: organizationAccount('owner') },
    });
    expect(entries('Organization')).toEqual(
      ORGANIZATION.filter((label) => !INSTANCE_ADMIN_ONLY.has(label)),
    );
    // The connections themselves stay with the instance admins: the page
    // shows this owner the merge rules of the organization's policy.
    expect(entries('Instance')).toEqual(['Source control', 'Provisioning']);
  });

  it('opens every section in the settings layout, without changing it, and Back returns to the entry page', async () => {
    const app = await renderApp({ route: '/archived', mock: ADMIN });
    click(named<HTMLButtonElement>(`${MAIN} button`, 'Settings')!);
    await arrive(app, '/settings');
    const expected = chrome();
    expect(expected).toEqual({ main: false, settings: true, title: 'Settings' });

    const all = links();
    expect(all).toHaveLength(5 + ORGANIZATION.length + INSTANCE.length);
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
    expect(all).toHaveLength(5 + ORGANIZATION.length + INSTANCE.length);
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
    const app = await renderApp({ route: '/settings/organization/policies', mock: ADMIN });
    await arrive(app, '/settings/organization/policies');
    expect(chrome()).toEqual({ main: false, settings: true, title: 'Settings' });
    expect(named(`${NAV} a`, 'Policies')?.getAttribute('aria-current')).toBe('page');
    press(document.body, 'Escape');
    await waitFor(() => app.router.state.location.pathname === '/');
    expect(document.querySelector(NAV)).toBeNull();
  });

  it('opens Policies from the address of the former Policy defaults page', async () => {
    const app = await renderApp({ route: '/settings/policy-defaults', mock: ADMIN });
    await arrive(app, '/settings/organization/policies');
    expect(named(`${NAV} a`, 'Policies')?.getAttribute('aria-current')).toBe('page');
    expect(named(`${NAV} a`, 'Policy defaults')).toBeNull();
  });

  it('returns on Escape to the page before Settings, across groups', async () => {
    const app = await renderApp({ route: '/archived', mock: ADMIN });
    click(named<HTMLButtonElement>(`${MAIN} button`, 'Settings')!);
    await arrive(app, '/settings');
    click(named(`${NAV} a`, 'Members')!);
    await arrive(app, '/settings/organization/members');
    click(named(`${NAV} a`, 'Single sign-on')!);
    await arrive(app, '/settings/sso');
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
      'Members',
    ],
    [
      'a filtered usage page',
      `${BUDGETS_SETTINGS_PAGE_PATH}?member=${sampleMembers(ADMIN.organizationAccount)[1]!.userId}`,
      'Usage and budgets',
    ],
    ['the organization overview', '/settings/organization', 'Overview'],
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
      ['saml', 'Instance', 'Single sign-on'],
      ['scim', 'Instance', 'Provisioning'],
    ] as const) {
      typeInto(search, term);
      expect(entries(group), term).toContain(section);
      expect(named('main h3', section), term).not.toBeNull();
    }
  });
});
