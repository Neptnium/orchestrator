// @vitest-environment jsdom
import {
  BUDGETS_SETTINGS_PAGE_PATH,
  SOURCE_CONTROL_SETTINGS_PAGE_PATH,
  usageInsightsPath,
  instanceRepositoryGrantPath,
  organizationInvitationsPath,
  organizationMembersPath,
  organizationTeamsPath,
} from '@app/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { field, hasText, named, renderApp, typeInto, waitFor } from '../../../test/app';
import { button, cleanup, click, press } from '../../../test/dom';
import { account } from '../../../test/fixtures/v2/auth/account';
import {
  organizationAccount,
  sampleInvitation,
  sampleMembers,
  team,
} from '../../../test/fixtures/v2/organizations/data';
import { organizationFailure } from '../../../test/fixtures/v2/organizations/fixtures';
import { json } from '../../../test/fixtures/v2/responses';
import { memberTeams, richRoster, sampleDetail, sampleGrants, syncedDirectory } from './fixtures';

const members = '/settings/organization/members';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function search(value: string) {
  const input = document.querySelector<HTMLInputElement>('input[aria-label="Search members"]');
  if (input === null) throw new Error('Missing search');
  typeInto(input, value);
}

function rowNames(): string[] {
  return [...document.querySelectorAll('table[aria-label="Members"] tbody tr')].map(
    (row) => row.querySelector('td')?.textContent ?? '',
  );
}

/** Opens the select trigger named `label` and picks the option whose text contains `option`. */
function pick(label: string, option: string) {
  const trigger = document.querySelector<HTMLButtonElement>(`button[aria-label^="${label}:"]`);
  if (trigger === null) throw new Error(`Missing select trigger: ${label}`);
  click(trigger);
  const item = [...document.querySelectorAll<HTMLElement>('[role^="menuitem"]')].find((element) =>
    element.textContent.includes(option),
  );
  if (item === undefined) throw new Error(`Missing option ${option} in ${label}`);
  click(item);
}

describe('review round 1 (QA3)', () => {
  it("keeps a removed member's page read-only", async () => {
    const me = organizationAccount();
    const roster = richRoster(me).map((person) =>
      person.email === 'omar@example.com' ? { ...person, disabled: true } : person,
    );
    const omar = roster[1]!;
    await renderApp({
      route: `${members}/${omar.userId}`,
      mock: { organizationAccount: me, organizationMembers: roster },
    });
    await waitFor(() => hasText('Retry failed webhooks'));
    expect(document.querySelector(`button[aria-label^="Role for ${omar.email}"]`)).toBeNull();
    expect(named('button', 'Add to team')).toBeNull();
    expect(named('button', 'Remove from Payments')).toBeNull();
    expect(hasText('Admin')).toBe(true);
  });

  it('shows the identities error, not an empty inventory, when a list fails', async () => {
    const me = organizationAccount('owner', true);
    await renderApp({
      route: members,
      mock: {
        organizationAccount: me,
        organizationMembers: richRoster(me),
        organizationInvitations: [],
      },
      respond: ({ method, pathname }) =>
        method === 'GET' && pathname === `/api/organizations/${team.id}/repository-grants`
          ? json(500, { statusCode: 500, error: 'Internal Server Error', message: 'boom' })
          : undefined,
    });
    await waitFor(() => hasText('Could not load agent identities'));
    expect(hasText('No organization key or repository grant yet.')).toBe(false);
    expect(named('button', 'Try again')).not.toBeNull();
  });
});

describe('members layout', () => {
  it('draws one toolbar over the table, the identities card and no native select', async () => {
    const me = organizationAccount();
    await renderApp({
      route: members,
      mock: {
        organizationAccount: me,
        organizationMembers: richRoster(me),
        organizationInvitations: [],
      },
    });
    await waitFor(() => hasText('omar@example.com'));
    // The page title names the page; the toolbar repeats no "Members" heading.
    expect(
      [...document.querySelectorAll('h3')].map((heading) => heading.textContent),
    ).not.toContain('Members');
    // A fresh organization has no identity yet: the card still shows, with its empty state.
    await waitFor(() => hasText('Agent identities'));
    expect(hasText('No organization key or repository grant yet.')).toBe(true);
    expect(document.querySelector('select')).toBeNull();
    pick('Filter by role', 'Viewer');
    await waitFor(() => rowNames().length === 2);
  });
});

describe('removed members', () => {
  it('keeps removed members out of the list and the count, read-only in a Removed view', async () => {
    const me = organizationAccount();
    const roster = richRoster(me).map((person) =>
      person.email === 'sam@example.com' ? { ...person, disabled: true } : person,
    );
    await renderApp({
      route: members,
      mock: { organizationAccount: me, organizationMembers: roster, organizationInvitations: [] },
    });
    await waitFor(() => hasText('omar@example.com'));
    expect(hasText('sam@example.com')).toBe(false);
    expect(hasText('5 people')).toBe(true);
    pick('Show', 'Removed');
    await waitFor(() => rowNames().length === 1);
    expect(rowNames()[0]).toContain('Sam');
    expect(document.querySelector('button[aria-label^="Role for sam@example.com"]')).toBeNull();
    expect(named('button', 'Actions for sam@example.com')).toBeNull();
    const row = document.querySelector('tbody tr');
    expect(row?.textContent).toContain('Removed');
    expect(row?.textContent).toContain('Member');
  });
});

describe('members table', () => {
  it('shows teams, running agents, last activity, counts and the directory status', async () => {
    const me = organizationAccount();
    await renderApp({
      route: members,
      mock: {
        organizationAccount: me,
        organizationMembers: richRoster(me),
        directoryStatus: syncedDirectory,
      },
    });
    await waitFor(() => hasText('SSO · SCIM synced'));
    expect(hasText('6 people')).toBe(true);
    const omar = [...document.querySelectorAll('tbody tr')].find((row) =>
      row.textContent.includes('omar@example.com'),
    );
    expect(omar?.textContent).toContain('Payments');
    expect(omar?.textContent).toContain('Platform');
    expect(omar?.querySelector('time')?.getAttribute('datetime')).toBe(
      richRoster(me)[1]?.lastActiveAt,
    );
    expect(omar?.querySelector('a')?.getAttribute('href')).toBe(
      `${members}/${richRoster(me)[1]?.userId ?? ''}`,
    );
  });

  it('shows the approvals to merge of the organization, the one layer above the projects', async () => {
    await renderApp({
      route: members,
      mock: { organizationAccount: organizationAccount() },
      respond: ({ pathname }) => {
        if (pathname !== `/api/organizations/${team.id}/policies`) return undefined;
        return json(200, {
          policy: { approvalsToMerge: 1 },
          instanceDefaults: {},
          affectedProjects: [],
        });
      },
    });
    const card = await waitFor(() =>
      document.querySelector('section[aria-labelledby="inheritance-title"]'),
    );
    await waitFor(() => (card.textContent.includes('Approvals to merge') ? true : null));
    const rows = [...card.querySelectorAll('dt')].map((row) => [
      row.textContent,
      row.nextElementSibling?.textContent,
    ]);
    // One organization layer: no instance row above it, no team row under it.
    expect(rows.filter(([label]) => label?.includes('Approvals to merge'))).toEqual([
      ['Approvals to merge', '1'],
    ]);
    expect(card.textContent).toContain('never loosen it');
    expect(card.textContent).toContain('Organization → Projects');
    expect(card.textContent).not.toContain('Teams');
  });

  it('hides the directory pill when nothing is set up', async () => {
    await renderApp({ route: members, mock: { organizationAccount: organizationAccount() } });
    await waitFor(() => hasText('alex@example.com'));
    expect(hasText('SCIM')).toBe(false);
  });

  it('searches, filters by role and team, sorts and clears', async () => {
    const me = organizationAccount();
    await renderApp({
      route: members,
      mock: {
        organizationAccount: me,
        organizationMembers: richRoster(me),
        organizationInvitations: [],
      },
    });
    await waitFor(() => hasText('lena@example.com'));
    search('platform');
    await waitFor(() => rowNames().length === 2);
    expect(rowNames().join(' ')).toContain('Omar');
    expect(rowNames().join(' ')).toContain('Sam');
    search('');
    pick('Filter by role', 'Viewer');
    await waitFor(() => rowNames().length === 2);
    expect(rowNames().join(' ')).toContain('Dana');
    pick('Filter by role', 'All roles');
    pick('Filter by team', 'Finance');
    await waitFor(() => rowNames().length === 1);
    pick('Filter by team', 'Data');
    pick('Filter by role', 'Admin');
    await waitFor(() => hasText('No members match these filters.'));
    click(button('Clear filters'));
    await waitFor(() => rowNames().length === 6);
    click(button('Name'));
    expect(rowNames()[0]).toContain('Ahmed');
    expect(document.querySelector('th[aria-sort]')?.getAttribute('aria-sort')).toBe('ascending');
    click(button('Last active'));
    expect(rowNames()[0]).toContain('Priya');
  });

  it('changes a role inline with confirmation', async () => {
    const me = organizationAccount();
    const roster = richRoster(me);
    const app = await renderApp({
      route: members,
      mock: { organizationAccount: me, organizationMembers: roster },
    });
    await waitFor(() => hasText('sam@example.com'));
    pick('Role for sam@example.com', 'Admin');
    click(button('Change role'));
    await waitFor(() => hasText('Role saved for sam@example.com.'));
    expect(app.requests).toContainEqual({
      method: 'PATCH',
      path: organizationMembersPath(team.id, roster[3]?.userId ?? ''),
      body: { role: 'admin' },
    });
  });

  it('pages through 500 members fifty at a time', async () => {
    const me = organizationAccount();
    const many = Array.from({ length: 500 }, (_, index) => ({
      ...richRoster(me)[2]!,
      userId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      email: `person${String(index).padStart(3, '0')}@example.com`,
      displayName: null,
    }));
    await renderApp({
      route: members,
      mock: { organizationAccount: me, organizationMembers: many, organizationInvitations: [] },
    });
    await waitFor(() => hasText('1–50 of 500'));
    expect(rowNames()).toHaveLength(50);
    click(button('Next'));
    expect(hasText('51–100 of 500')).toBe(true);
    expect(rowNames()[0]).toContain('person050');
  });
});

describe('invitations in the member table', () => {
  it('invites from the dialog and shows the link once', async () => {
    const app = await renderApp({
      route: members,
      mock: { organizationAccount: organizationAccount() },
    });
    await waitFor(() => hasText('alex@example.com'));
    click(button('Invite'));
    await waitFor(() => field('Email') !== null);
    typeInto(field<HTMLInputElement>('Email')!, 'sam@example.com');
    click(button('Create invitation'));
    await waitFor(() => field('Invitation link') !== null);
    expect(app.requests).toContainEqual({
      method: 'POST',
      path: organizationInvitationsPath(team.id),
      body: { email: 'sam@example.com', role: 'member', expiresInHours: 168 },
    });
    click(button('Done'));
    await waitFor(() => field('Invitation link') === null);
  });

  it('keeps the dialog open until the invitation request settles', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<undefined>((resolve) => {
      release = () => {
        resolve(undefined);
      };
    });
    await renderApp({
      route: members,
      mock: { organizationAccount: organizationAccount() },
      respond: ({ method, pathname }) =>
        method === 'POST' && pathname === organizationInvitationsPath(team.id) ? held : undefined,
    });
    await waitFor(() => hasText('alex@example.com'));
    click(button('Invite'));
    await waitFor(() => field('Email') !== null);
    typeInto(field<HTMLInputElement>('Email')!, 'sam@example.com');
    click(button('Create invitation'));
    await waitFor(() => hasText('Creating…'));
    expect(button('Cancel').disabled).toBe(true);
    press(document.activeElement ?? document.body, 'Escape');
    expect(field('Email')).not.toBeNull();
    release();
    await waitFor(() => field('Invitation link') !== null);
  });

  it('lists a pending invitation with resend and revoke', async () => {
    const app = await renderApp({
      route: members,
      mock: {
        organizationAccount: organizationAccount(),
        organizationInvitations: [sampleInvitation],
      },
    });
    await waitFor(() => hasText('Pending'));
    click(button(`Resend invitation to ${sampleInvitation.email}`));
    await waitFor(() => field<HTMLInputElement>('Email')?.value === sampleInvitation.email);
    expect(hasText('A new link replaces the pending one')).toBe(true);
    click(button('Cancel'));
    click(button(`Revoke invitation for ${sampleInvitation.email}`));
    click(button('Revoke invitation'));
    await waitFor(() => hasText('Invitation revoked.'));
    expect(app.requests).toContainEqual(
      expect.objectContaining({
        method: 'DELETE',
        path: organizationInvitationsPath(team.id, sampleInvitation.id),
      }),
    );
  });

  it('hides invitations and the Invite button from members', async () => {
    const app = await renderApp({
      route: members,
      mock: { organizationAccount: organizationAccount('member') },
    });
    await waitFor(() => hasText('alex@example.com'));
    expect(named('button', 'Invite')).toBeNull();
    expect(app.requests.some(({ path }) => path === organizationInvitationsPath(team.id))).toBe(
      false,
    );
    expect(document.querySelector('table a')).toBeNull();
  });
});

describe('agent identities', () => {
  it('revokes a repository grant as an instance administrator', async () => {
    const app = await renderApp({
      route: members,
      mock: {
        organizationAccount: organizationAccount('owner', true),
        repositoryGrants: sampleGrants,
      },
    });
    const grant = sampleGrants[0]!;
    await waitFor(() => hasText('Agent identities'));
    click(button(`Revoke ${grant.connectionIdentity}`));
    click(button('Revoke'));
    await waitFor(() => hasText(`${grant.connectionIdentity} revoked.`));
    expect(app.requests).toContainEqual(
      expect.objectContaining({ method: 'DELETE', path: instanceRepositoryGrantPath(grant.id) }),
    );
  });

  it('lists identities and members with agent accounts in the Agents tab', async () => {
    const me = organizationAccount('owner', true);
    await renderApp({
      route: members,
      mock: {
        organizationAccount: me,
        organizationMembers: richRoster(me),
        repositoryGrants: sampleGrants,
      },
    });
    await waitFor(() => hasText('omar@example.com'));
    click(button('Agents'));
    await waitFor(() => hasText('Repository grants'));
    expect(hasText(sampleGrants[1]!.pattern)).toBe(true);
    expect(hasText('No organization provider keys.')).toBe(true);
    expect(hasText('2 accounts')).toBe(true);
  });
});

describe('policy inheritance', () => {
  it('shows the organization policy as the one layer, with no instance layer above it', async () => {
    await renderApp({
      route: members,
      mock: { organizationAccount: organizationAccount('owner', true) },
      respond: ({ method, pathname }) =>
        method === 'GET' && pathname === `/api/organizations/${team.id}/policies`
          ? json(200, {
              policy: { requirePullRequestReview: true, maxApprovalMode: 'auto' },
              instanceDefaults: {},
              affectedProjects: [],
            })
          : undefined,
    });
    const layer = await waitFor(
      () => document.querySelector('section[aria-labelledby="inheritance-title"] dl') ?? undefined,
    );
    const term = (label: string) =>
      [...layer.querySelectorAll('dt')].find((item) => item.textContent === label);
    const value = (label: string) => term(label)?.nextElementSibling;
    // Each line opens the page that edits its field.
    expect(
      Object.fromEntries(
        [...layer.querySelectorAll('dt a')].map((link) => [
          link.textContent,
          link.getAttribute('href'),
        ]),
      ),
    ).toEqual({
      Network: '/settings/network',
      'Review enforced by the git host': SOURCE_CONTROL_SETTINGS_PAGE_PATH,
      'Approvals to merge': SOURCE_CONTROL_SETTINGS_PAGE_PATH,
      'Approval mode': '/settings/agents',
      Agents: '/settings/agents',
    });
    expect(document.querySelector('a[href="/settings/organization/policies"]')).toBeNull();
    expect(value('Review enforced by the git host')?.textContent).toBe('Required');
    expect(value('Approval mode')?.textContent).toBe('auto');
    const card = document.querySelector('section[aria-labelledby="inheritance-title"]');
    expect(card?.textContent).not.toContain('Instance');
    expect(card?.querySelector('a[href="/settings/policy-defaults"]')).toBeNull();
  });
});

describe('member detail', () => {
  it('shows projects, sessions, accounts and activity, and edits teams', async () => {
    const me = organizationAccount();
    const roster = richRoster(me);
    const omar = roster[1]!;
    const app = await renderApp({
      route: `${members}/${omar.userId}`,
      mock: { organizationAccount: me, organizationMembers: roster },
    });
    await waitFor(() => hasText('Retry failed webhooks'));
    expect(hasText('payments-api')).toBe(true);
    expect(hasText('Work subscription')).toBe(true);
    expect(hasText('Team member added')).toBe(true);
    // Role and team controls use the select trigger, not a native select.
    expect(document.querySelector('select')).toBeNull();
    expect(named('button', 'Add to team')).not.toBeNull();
    const usage = named<HTMLAnchorElement>('a', "Open Omar's usage");
    expect(usage?.getAttribute('href')).toBe(`${BUDGETS_SETTINGS_PAGE_PATH}?member=${omar.userId}`);
    const teamsPath = organizationTeamsPath(team.id);
    const teams = app.requests.some(({ path }) => path === teamsPath);
    expect(teams).toBe(true);
    click(button('Remove from Payments'));
    await waitFor(() =>
      app.requests.some(
        ({ method, path }) =>
          method === 'DELETE' &&
          path === `${teamsPath}/${memberTeams.payments.id}/members/${omar.userId}`,
      ),
    );
  });

  it("opens the usage page with the member's filter selected", async () => {
    const alex = sampleMembers(organizationAccount())[1]!;
    const insights: URLSearchParams[] = [];
    await renderApp({
      route: `${members}/${alex.userId}`,
      mock: { organizationAccount: organizationAccount() },
      respond: (request) => {
        if (request.pathname === usageInsightsPath(team.id)) insights.push(request.searchParams);
        return undefined;
      },
    });
    const link = await waitFor(() => named<HTMLAnchorElement>('a', "Open alex's usage"));
    click(link);
    await waitFor(() => document.querySelector('#usage-breakdown-table table'));
    expect(insights[0]?.get('memberId')).toBe(alex.userId);
    const filter = [...document.querySelectorAll('label')]
      .find((label) => label.querySelector('span')?.textContent === 'Member')
      ?.querySelector('select');
    expect(filter?.value).toBe(alex.userId);
  });

  it('refuses the detail to a member', async () => {
    await renderApp({
      route: `${members}/${account.id}`,
      mock: { organizationAccount: organizationAccount('member') },
    });
    await waitFor(() => hasText('Admin access or higher is required.'));
  });
});

function menuItem(text: string): HTMLElement {
  const item = [...document.querySelectorAll<HTMLElement>('[role^="menuitem"]')].find((element) =>
    element.textContent.includes(text),
  );
  if (item === undefined) throw new Error(`Missing menu item: ${text}`);
  return item;
}

describe('remove from organization', () => {
  it('removes a member from the row menu after typing their name', async () => {
    const me = organizationAccount();
    const roster = richRoster(me);
    const sam = roster[3]!;
    const app = await renderApp({
      route: members,
      mock: { organizationAccount: me, organizationMembers: roster, organizationInvitations: [] },
    });
    await waitFor(() => hasText(sam.email));
    click(button(`Actions for ${sam.email}`));
    click(menuItem('Remove from organization'));
    await waitFor(() => hasText('Remove Sam from the organization?'));
    expect(hasText("1 is running in the organization's projects now.")).toBe(true);
    expect(hasText('Their account is deactivated: they can no longer sign in')).toBe(true);
    // Sam is managed by SCIM: only the identity provider can bring the account back.
    expect(hasText('Your identity provider (SCIM) can reactivate the account.')).toBe(true);
    expect(hasText('Sessions, projects and personal agent accounts are kept.')).toBe(true);
    const confirm = button('Remove from organization');
    expect(confirm.disabled).toBe(true);
    typeInto(field<HTMLInputElement>(`Type ${sam.email} or Sam to confirm`)!, 'sa');
    expect(confirm.disabled).toBe(true);
    typeInto(field<HTMLInputElement>(`Type ${sam.email} or Sam to confirm`)!, 'sam');
    expect(confirm.disabled).toBe(false);
    click(confirm);
    await waitFor(() => hasText(`${sam.email} was removed from the organization.`));
    expect(app.requests).toContainEqual(
      expect.objectContaining({
        method: 'DELETE',
        path: organizationMembersPath(team.id, sam.userId),
      }),
    );
    await waitFor(() => named('button', `Actions for ${sam.email}`) === null);
  });

  it('says when a removed account cannot be reactivated', async () => {
    const me = organizationAccount();
    await renderApp({
      route: members,
      mock: {
        organizationAccount: me,
        organizationMembers: richRoster(me),
        organizationInvitations: [],
      },
    });
    await waitFor(() => hasText('lena@example.com'));
    click(button('Actions for lena@example.com'));
    click(menuItem('Remove from organization'));
    await waitFor(() => hasText('Remove Lena from the organization?'));
    expect(hasText('It cannot be reactivated later: removal is final for now.')).toBe(true);
  });

  it('counts only active owners when offering removal', async () => {
    const me = organizationAccount();
    const roster = richRoster(me).map((person, index) =>
      index === 1 ? { ...person, role: 'owner' as const, disabled: true } : person,
    );
    await renderApp({
      route: members,
      mock: { organizationAccount: me, organizationMembers: roster, organizationInvitations: [] },
    });
    await waitFor(() => hasText('ahmed@example.com'));
    expect(named('button', `Actions for ${account.email}`)).toBeNull();
    cleanup();
    await renderApp({
      route: `${members}/${account.id}`,
      mock: { organizationAccount: me, organizationMembers: roster },
    });
    await waitFor(() => hasText('Retry failed webhooks'));
    expect(named('button', 'Leave organization')).toBeNull();
    expect(hasText('Assign another owner first')).toBe(true);
  });

  it('says that every active session stops, personal ones included', async () => {
    const me = organizationAccount();
    await renderApp({
      route: members,
      mock: {
        organizationAccount: me,
        organizationMembers: richRoster(me),
        organizationInvitations: [],
      },
    });
    await waitFor(() => hasText('lena@example.com'));
    click(button('Actions for lena@example.com'));
    click(menuItem('Remove from organization'));
    await waitFor(() => hasText('Remove Lena from the organization?'));
    expect(hasText('No session is running')).toBe(false);
    expect(hasText('All their active sessions stop, personal ones included.')).toBe(true);
  });

  it('never says a member owns no project from a list the caller may not fully see', async () => {
    const me = organizationAccount();
    const roster = richRoster(me);
    const omar = roster[1]!;
    await renderApp({
      route: `${members}/${omar.userId}`,
      mock: { organizationAccount: me, organizationMembers: roster },
      respond: ({ method, pathname }) =>
        method === 'GET' && pathname === organizationMembersPath(team.id, omar.userId)
          ? json(200, { ...sampleDetail(omar), projects: [] })
          : undefined,
    });
    await waitFor(() => hasText('Retry failed webhooks'));
    click(button('Remove from organization'));
    await waitFor(() => hasText('Remove Omar from the organization?'));
    expect(hasText('They own no project.')).toBe(false);
    expect(hasText('Projects they own move to you.')).toBe(true);
  });

  it('uses the generic transfer wording for an instance admin with the member role', async () => {
    // Organization role member: the detail lists only the projects this caller may read.
    const me = organizationAccount('member', true);
    const roster = richRoster(me);
    const omar = roster[1]!;
    const app = await renderApp({
      route: `${members}/${omar.userId}`,
      mock: { organizationAccount: me, organizationMembers: roster },
      respond: ({ method, pathname }) =>
        method === 'GET' && pathname === organizationMembersPath(team.id, omar.userId)
          ? json(200, { ...sampleDetail(omar), projects: [] })
          : undefined,
    });
    await waitFor(() => hasText('Retry failed webhooks'));
    click(button('Remove from organization'));
    await waitFor(() => hasText('Remove Omar from the organization?'));
    expect(hasText('They own no project.')).toBe(false);
    expect(hasText('Projects they own move to you.')).toBe(true);
    typeInto(field<HTMLInputElement>(`Type ${omar.email} or Omar to confirm`)!, 'Omar');
    const confirm = [...document.querySelectorAll('button')].find(
      (element) => element.type === 'submit' && element.textContent === 'Remove from organization',
    );
    click(confirm!);
    await waitFor(() =>
      app.requests.some(
        ({ method, path }) =>
          method === 'DELETE' && path === organizationMembersPath(team.id, omar.userId),
      ),
    );
  });

  it('does not list owned projects from a partial project preview', async () => {
    const me = organizationAccount();
    const roster = richRoster(me);
    const omar = roster[1]!;
    const projects = Array.from({ length: 20 }, (_, index) => ({
      id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      name: `shared-${String(index).padStart(2, '0')}`,
      relation: 'member' as const,
    }));
    await renderApp({
      route: `${members}/${omar.userId}`,
      mock: { organizationAccount: me, organizationMembers: roster },
      respond: ({ method, pathname }) =>
        method === 'GET' && pathname === organizationMembersPath(team.id, omar.userId)
          ? json(200, { ...sampleDetail(omar), projects })
          : undefined,
    });
    await waitFor(() => hasText('shared-00'));
    click(button('Remove from organization'));
    await waitFor(() => hasText('Remove Omar from the organization?'));
    expect(hasText('They own no project.')).toBe(false);
    expect(hasText('Projects they own move to you.')).toBe(true);
  });

  it('offers no removal of the last owner', async () => {
    const me = organizationAccount();
    await renderApp({
      route: members,
      mock: {
        organizationAccount: me,
        organizationMembers: richRoster(me),
        organizationInvitations: [],
      },
    });
    await waitFor(() => hasText('omar@example.com'));
    expect(named('button', `Actions for ${account.email}`)).toBeNull();
    expect(named('button', 'Actions for omar@example.com')).not.toBeNull();
  });

  it('offers no removal of an owner to an admin', async () => {
    const me = organizationAccount('admin');
    const roster = richRoster(me).map((person, index) =>
      index === 1 ? { ...person, role: 'owner' as const } : person,
    );
    await renderApp({
      route: members,
      mock: { organizationAccount: me, organizationMembers: roster, organizationInvitations: [] },
    });
    await waitFor(() => hasText('omar@example.com'));
    expect(named('button', 'Actions for omar@example.com')).toBeNull();
    expect(named('button', 'Actions for sam@example.com')).not.toBeNull();
  });

  it('lists the projects that move and explains a refusal on the detail page', async () => {
    const me = organizationAccount();
    const roster = richRoster(me);
    const omar = roster[1]!;
    await renderApp({
      route: `${members}/${omar.userId}`,
      mock: { organizationAccount: me, organizationMembers: roster },
      respond: ({ method, pathname }) =>
        method === 'DELETE' && pathname === organizationMembersPath(team.id, omar.userId)
          ? organizationFailure('instance_admin_member')
          : undefined,
    });
    await waitFor(() => hasText('Retry failed webhooks'));
    click(button('Remove from organization'));
    await waitFor(() => hasText('Remove Omar from the organization?'));
    // The visible list is filtered by the caller's access: examples, never the full list.
    expect(hasText('Projects they own move to you, including payments-api.')).toBe(true);
    typeInto(field<HTMLInputElement>(`Type ${omar.email} or Omar to confirm`)!, omar.email);
    const confirm = [...document.querySelectorAll('button')].find(
      (element) => element.type === 'submit' && element.textContent === 'Remove from organization',
    );
    click(confirm!);
    await waitFor(() => hasText('An instance administrator account cannot be removed.'));
  });
});
