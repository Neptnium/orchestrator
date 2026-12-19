// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { toAdminSections } from '../src/features/admin-nav/admin-sections';
import type { SettingsSection } from '../src/features/instance-settings/sections';
import { named, renderApp, typeInto, waitFor } from './app';
import { cleanup, click, press } from './dom';
import { organizationAccount } from './fixtures/v2/organizations/data';

/** An owner of the organization who also administers the instance. */
const ADMIN = { organizationAccount: organizationAccount('owner', true) };

const MAIN = 'nav[aria-label="Main"]';
const SETTINGS_NAV = 'nav[aria-label="Settings sections"]';

afterEach(() => {
  cleanup();
  localStorage.clear();
});

/** The Admin group's disclosure button, or null. */
function adminToggle(): HTMLButtonElement | null {
  return named<HTMLButtonElement>(`${MAIN} section h2 button`, 'Admin');
}

/** Labels of the Admin group's links, in order. */
function adminEntries(): string[] {
  const body = document.getElementById(adminToggle()?.getAttribute('aria-controls') ?? '');
  return [...(body?.querySelectorAll('a') ?? [])].map((link) => link.textContent);
}

/** Labels of the Admin group's links outside the fold, in order. */
function mainEntries(): string[] {
  const body = document.getElementById(adminToggle()?.getAttribute('aria-controls') ?? '');
  return [...(body?.querySelectorAll(':scope > a') ?? [])].map((link) => link.textContent);
}

/** The fold's "Show N more" / "Show less" button, or null. */
function moreToggle(): HTMLButtonElement | null {
  return document.querySelector<HTMLButtonElement>(
    `${MAIN} section button[aria-controls]:not(h2 button)`,
  );
}

/** Labels of the folded Admin entries, in order. */
function foldedEntries(): string[] {
  const list = document.getElementById(moreToggle()?.getAttribute('aria-controls') ?? '');
  return [...(list?.querySelectorAll('a') ?? [])].map((link) => link.textContent);
}

/** The reference sidebar's Admin pages, in its order, as label prefixes (SPEC.md, Sidebar). */
const REFERENCE = [
  'context',
  'memory',
  'policies',
  'sandboxes',
  'members',
  'audit',
  'usage',
  'budgets',
];

/**
 * Rank of a label in {@link REFERENCE}.
 * @param label - An entry's label.
 * @returns Its index, or -1 when it is not a reference page.
 */
function referenceRank(label: string): number {
  return REFERENCE.findIndex((name) => label.toLowerCase().startsWith(name));
}

/**
 * Checks the rendered group against the layout rules rather than a pinned
 * list, so a new admin page needs no edit here: Overview first, then only
 * reference pages in the reference order, every other page folded.
 * @param mustList - Reference pages the fixture user may open.
 */
function expectReferenceLayout(mustList: readonly string[]): void {
  const [first, ...main] = mainEntries();
  expect(first).toBe('Overview');
  const ranks = main.map(referenceRank);
  expect(ranks.every((rank) => rank >= 0)).toBe(true);
  expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
  expect(main).toEqual(expect.arrayContaining([...mustList]));
  expect(foldedEntries().filter((label) => referenceRank(label) >= 0)).toEqual([]);
}

/** The top bar's page heading. */
function heading(): string {
  return document.querySelector('header h1, h1')?.textContent ?? '';
}

describe('visibility', () => {
  it('shows a member only the Context page in the Admin group', async () => {
    await renderApp({ route: '/', mock: { organizationAccount: organizationAccount('member') } });
    expect(document.querySelector(MAIN)).not.toBeNull();
    expect(adminEntries()).toEqual(['Context']);
    expect(moreToggle()).toBeNull();
  });

  it('lists the overview and reference pages to an organization admin, the rest folded', async () => {
    await renderApp({ route: '/', mock: { organizationAccount: organizationAccount('owner') } });
    expectReferenceLayout(['Policies', 'Members', 'Audit log', 'Usage and budgets']);
    const more = moreToggle()!;
    expect(more.getAttribute('aria-expanded')).toBe('false');
    expect(more.textContent).toBe(`Show ${String(foldedEntries().length)} more`);
    expect(document.getElementById(more.getAttribute('aria-controls')!)?.hidden).toBe(true);
    expect(foldedEntries()).toEqual(expect.arrayContaining(['Teams', 'Invitations', 'Secrets']));
    expect(adminEntries()).not.toContain('Source control');
    expect(adminEntries()).not.toContain('Single sign-on');
  });

  it('adds the instance pages for an instance admin, folded', async () => {
    await renderApp({ route: '/', mock: ADMIN });
    expectReferenceLayout(['Policies', 'Members', 'Audit log', 'Usage and budgets']);
    expect(foldedEntries()).toEqual(
      expect.arrayContaining(['Source control', 'Single sign-on', 'Policy defaults']),
    );
    expect(adminEntries().filter((label) => label === 'Audit log')).toHaveLength(1);
  });
});

describe('toAdminSections', () => {
  const section = (path: string, label: string): SettingsSection => ({
    path,
    label,
    icon: 'gear',
    rows: [],
  });

  it('places a section added to the settings definitions by itself', () => {
    const sections = [
      section('/settings/organization', 'Overview'),
      section('/settings/organization/members', 'Members'),
      section('/settings/organization/policies', 'Policies'),
      section('/settings/organization/secrets', 'Secrets'),
      section('/settings/organization/sandboxes', 'Sandboxes'),
      section('/settings/organization/memory', 'Memory'),
      section('/settings/organization/context', 'Context'),
      section('/settings/organization/new-page', 'New page'),
    ];
    expect(
      toAdminSections(sections).map(({ label, exact, primary }) => [label, exact, primary]),
    ).toEqual([
      ['Overview', true, true],
      ['Context', false, true],
      ['Memory', false, true],
      ['Policies', false, true],
      ['Sandboxes', false, true],
      ['Members', false, true],
      ['Secrets', false, false],
      ['New page', false, false],
    ]);
  });
});

describe('the folded entries', () => {
  it('open by themselves on a folded page, which stays highlighted', async () => {
    await renderApp({ route: '/settings/organization/teams', mock: ADMIN });
    await waitFor(() => heading() === 'AdminTeams');
    expect(moreToggle()?.getAttribute('aria-expanded')).toBe('true');
    expect(moreToggle()?.textContent).toBe('Show less');
    expect(named(`${MAIN} a`, 'Teams')?.getAttribute('aria-current')).toBe('page');
    // Folding them again is the user's choice, even on that page.
    click(moreToggle()!);
    expect(moreToggle()?.getAttribute('aria-expanded')).toBe('false');
  });

  it('remember per user that they are shown', async () => {
    await renderApp({ route: '/', mock: ADMIN });
    click(moreToggle()!);
    expect(moreToggle()?.getAttribute('aria-expanded')).toBe('true');
    expect(localStorage.getItem(`shell.group.admin.${ADMIN.organizationAccount.id}.more`)).toBe(
      'true',
    );
    cleanup();
    await renderApp({ route: '/', mock: ADMIN });
    expect(moreToggle()?.getAttribute('aria-expanded')).toBe('true');
    expect(named(`${MAIN} a`, 'Secrets')?.closest('[hidden]')).toBeNull();
  });
});

describe('admin pages', () => {
  it('opens an entry in the main area, keeps the main sidebar, and goes Back', async () => {
    const { router } = await renderApp({ route: '/', mock: ADMIN });
    click(named(`${MAIN} a`, 'Members')!);
    await waitFor(() => router.state.location.pathname === '/settings/organization/members');
    await waitFor(() => heading().includes('Members'));
    expect(document.querySelector(MAIN)).not.toBeNull();
    expect(document.querySelector(SETTINGS_NAV)).toBeNull();
    expect(heading()).toBe('AdminMembers');
    expect(named(`${MAIN} a`, 'Members')?.getAttribute('aria-current')).toBe('page');
    // The overview is a parent path: it is highlighted only on its own page.
    expect(named(`${MAIN} a`, 'Overview')?.getAttribute('aria-current')).toBeNull();

    router.history.back();
    await waitFor(() => router.state.location.pathname === '/');
    expect(adminToggle()).not.toBeNull();
  });

  it('opens a deep link with the main sidebar and the active entry', async () => {
    await renderApp({ route: '/settings/organization/policies', mock: ADMIN });
    await waitFor(() => heading() === 'AdminPolicies');
    expect(document.querySelector(SETTINGS_NAV)).toBeNull();
    expect(named(`${MAIN} a`, 'Policies')?.getAttribute('aria-current')).toBe('page');
  });

  it('keeps the settings chrome for personal settings, which still reach every admin page', async () => {
    const { router } = await renderApp({ route: '/settings/tokens', mock: ADMIN });
    await waitFor(() => heading() === 'Settings');
    expect(document.querySelector(MAIN)).toBeNull();
    expect(document.querySelector(SETTINGS_NAV)).not.toBeNull();

    // The settings navigation still lists the organization pages.
    const org = `${SETTINGS_NAV} [role="group"][aria-label="Organization"]`;
    expect(named(`${org} a`, 'Members')).not.toBeNull();
    click(named(`${org} a`, 'Members')!);
    await waitFor(() => router.state.location.pathname === '/settings/organization/members');
    await waitFor(() => document.querySelector(MAIN) !== null);
    expect(document.querySelector(SETTINGS_NAV)).toBeNull();

    // Back returns to the personal page and its settings chrome.
    router.history.back();
    await waitFor(() => router.state.location.pathname === '/settings/tokens');
    await waitFor(() => document.querySelector(SETTINGS_NAV) !== null);
    expect(heading()).toBe('Settings');
  });
});

describe('collapse, rail and drawer', () => {
  it('remembers per user that the group is collapsed', async () => {
    await renderApp({ route: '/', mock: ADMIN });
    const toggle = adminToggle()!;
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    click(toggle);
    expect(adminToggle()?.getAttribute('aria-expanded')).toBe('false');
    expect(localStorage.getItem(`shell.group.admin.${ADMIN.organizationAccount.id}.open`)).toBe(
      'false',
    );

    cleanup();
    await renderApp({ route: '/', mock: ADMIN });
    expect(adminToggle()?.getAttribute('aria-expanded')).toBe('false');
    expect(document.getElementById(adminToggle()!.getAttribute('aria-controls')!)?.hidden).toBe(
      true,
    );
  });

  it('is keyboard operable: a disclosure button and links in tab order', async () => {
    await renderApp({ route: '/', mock: ADMIN });
    const toggle = adminToggle()!;
    expect(toggle.tagName).toBe('BUTTON');
    const body = document.getElementById(toggle.getAttribute('aria-controls')!)!;
    const links = [...body.querySelectorAll('a')];
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect(link.getAttribute('href')).toMatch(/^\/settings\//);
      expect(link.getAttribute('tabindex')).not.toBe('-1');
    }
  });

  it('shows the entries as named icons in the collapsed sidebar', async () => {
    localStorage.setItem('shell.sidebarOpen', 'false');
    await renderApp({ route: '/', mock: ADMIN });
    const rail = document.querySelector(`${MAIN} [role="group"][aria-label="Admin"]`);
    expect(rail).not.toBeNull();
    expect(named(`${MAIN} [aria-label="Admin"] a`, 'Members')).not.toBeNull();
    // The folded entries are one click away in the expanded sidebar.
    expect(named(`${MAIN} [aria-label="Admin"] a`, 'Teams')).toBeNull();
    expect(adminToggle()).toBeNull();
  });

  it('shows the group in the phone drawer, which Escape closes', async () => {
    await renderApp({ route: '/settings/organization/members', mobile: true, mock: ADMIN });
    click(named<HTMLButtonElement>('button', 'Open navigation')!);
    const drawer = '[role="dialog"][aria-label="Navigation"]';
    expect(document.querySelector(`${drawer} ${MAIN}`)).not.toBeNull();
    expect(named(`${drawer} a`, 'Members')?.getAttribute('aria-current')).toBe('page');
    press(document.activeElement ?? document.body, 'Escape');
    await waitFor(() => document.querySelector(drawer) === null);
  });
});

describe('the settings screen boundary', () => {
  const POLICIES = '/settings/organization/policies';

  it('records an Admin page as the place Settings Back returns to', async () => {
    const { router } = await renderApp({ route: '/', mock: ADMIN });
    click(named(`${MAIN} a`, 'Policies')!);
    await waitFor(() => router.state.location.pathname === POLICIES);
    click(named<HTMLButtonElement>(`${MAIN} button`, 'Settings')!);
    await waitFor(() => document.querySelector(SETTINGS_NAV) !== null);
    click(named(`${SETTINGS_NAV} button`, 'Back')!);
    await waitFor(() => router.state.location.pathname !== '/settings');
    expect(router.state.location.pathname).toBe(POLICIES);
  });

  it('clears the settings search on the way back to an Admin page', async () => {
    const { router } = await renderApp({ route: POLICIES, mock: ADMIN });
    await waitFor(() => heading() === 'AdminPolicies');
    click(named<HTMLButtonElement>(`${MAIN} button`, 'Settings')!);
    const search = await waitFor(() =>
      named<HTMLInputElement>(`${SETTINGS_NAV} input`, 'Search settings'),
    );
    typeInto(search, 'tokens');
    await waitFor(() => named('main h2', 'Search results') !== null);
    router.history.back();
    await waitFor(() => router.state.location.pathname === POLICIES);
    await waitFor(() => named('main h2', 'Policies') !== null);
    expect(named('main h2', 'Search results')).toBeNull();
  });
});
