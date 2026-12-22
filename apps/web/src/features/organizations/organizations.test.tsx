// @vitest-environment jsdom
import {
  ACCOUNT_DATA_SETTINGS_PATH,
  BUDGETS_SETTINGS_PAGE_PATH,
  budgetUsagePath,
  INVITATION_ACCEPT_PATH,
  INVITATION_PREVIEW_PATH,
  INVITATION_REGISTER_PATH,
  MODEL_ROUTING_SETTINGS_PATH,
  ORGANIZATIONS_API_PATH,
  ORGANIZATION_DATA_SETTINGS_PATH,
  SAML_PROVIDERS_PATH,
  SOURCE_CONTROL_SETTINGS_PAGE_PATH,
  SSO_OPTIONS_PATH,
  SSO_PROVIDERS_PATH,
  organizationInvitationsPath,
  organizationMembersPath,
  organizationMergeRulesPath,
  organizationPath,
  scimSettingsPath,
  organizationSecretsPath,
  usageInsightsPath,
} from '@app/protocol';
import { defaultScheduler, notifyManager } from '@tanstack/react-query';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { field, hasText, named, renderApp, typeInto, waitFor } from '../../../test/app';
import { button, cleanup, click, focused, press } from '../../../test/dom';
import { workerBySlug } from '../../../test/fixtures/v2';
import { usageInsights } from '../../../test/fixtures/v2/admin-usage/data';
import { account } from '../../../test/fixtures/v2/auth/account';
import {
  organizationAccount,
  sampleInvitation,
  sampleInvitationPreview,
  sampleInvitationToken,
  sampleMembers,
  team,
} from '../../../test/fixtures/v2/organizations/data';
import { organizationFailure } from '../../../test/fixtures/v2/organizations/fixtures';
import { json, noContent } from '../../../test/fixtures/v2/responses';
import { projectRecord } from '../../../test/fixtures/v2/shared/project';
import { authKeys } from '../auth/queries';

const general = '/settings/organization';
const members = `${general}/members`;
const invitations = `${general}/invitations`;
const invite = `/invite#${sampleInvitationToken}`;

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function select(label: string, value: string) {
  const id = [...document.querySelectorAll('label')].find(
    (item) => item.textContent === label,
  )?.htmlFor;
  const control = id === undefined ? null : document.getElementById(id);
  if (!(control instanceof HTMLSelectElement)) throw new Error(`Missing select: ${label}`);
  act(() => {
    control.value = value;
    control.dispatchEvent(new Event('change', { bubbles: true }));
  });
  return control;
}

function input(label: string) {
  const control = field<HTMLInputElement>(label);
  if (control === null) throw new Error(`Missing input: ${label}`);
  return control;
}

describe('organization settings', () => {
  it('saves organization policy and shows projects blocked by it', async () => {
    const path = `/api/organizations/${team.id}/policies`;
    let saved = false;
    const blocked = {
      id: team.id,
      name: 'Blocked project',
      violations: [
        {
          scope: 'organization',
          policy: 'requireHardenedSandbox',
          field: 'sandbox.hardened',
          message: 'The organization policy requires hardened sandboxes.',
        },
      ],
    };
    // Set on Network and Source control: this page sends them back as they are.
    const elsewhere = {
      requireRestrictedEgress: true,
      allowedExtraHosts: [],
      allowedMcpServers: [],
      requirePullRequestReview: true,
      approvalsToMerge: 2,
    };
    const app = await renderApp({
      route: `${general}/policies`,
      mock: { organizationAccount: organizationAccount('admin') },
      respond: ({ method, pathname }) => {
        if (pathname !== path) return undefined;
        if (method === 'PUT') saved = true;
        return json(200, {
          policy: saved ? { ...elsewhere, requireHardenedSandbox: true } : elsewhere,
          instanceDefaults: {},
          affectedProjects: saved ? [blocked] : [],
        });
      },
    });
    await waitFor(() => hasText('All project settings comply.'));
    expect(hasText('Limit agent execution modes')).toBe(false);
    const hardened = document.querySelector<HTMLInputElement>(
      'input[name="requireHardenedSandbox"]',
    );
    if (hardened === null) throw new Error('Missing hardened sandbox checkbox');
    click(hardened);
    click(button('Save policies'));
    await waitFor(() => hasText('Blocked project') && hasText('Policies saved.'));
    expect(app.requests).toContainEqual({
      method: 'PUT',
      path,
      body: { ...elsewhere, requireHardenedSandbox: true },
    });
  });

  it('leaves the sandbox size, network and merge settings to their pages, and links to them', async () => {
    await renderApp({
      route: `${general}/policies`,
      mock: { organizationAccount: organizationAccount('owner') },
      respond: ({ pathname }) =>
        pathname === `/api/organizations/${team.id}/policies`
          ? json(200, { policy: {}, instanceDefaults: {}, affectedProjects: [] })
          : undefined,
    });
    await waitFor(() => hasText('All project settings comply.'));
    for (const name of ['restrictEgress', 'projectHosts', 'restrictMcp', 'requireReview']) {
      expect(document.querySelector(`input[name="${name}"]`), name).toBeNull();
    }
    expect(field('Approvals to merge')).toBeNull();
    // The size tiers are on Sandboxes; the policy's disk and process caps stay.
    expect(document.querySelector('input[name="default.cpus"]')).toBeNull();
    expect(hasText('Automatic approval maximum')).toBe(false);
    expect(field('Disk (GiB)')).not.toBeNull();
    expect(field('Processes (PIDs)')).not.toBeNull();
    const moved = document.querySelector('main section[aria-label="Moved settings"]');
    expect(
      Array.from(moved?.querySelectorAll('li') ?? [], (item) => item.textContent.trim()),
    ).toEqual([
      'Sandbox size: Sandboxes',
      'Restricted egress, Hosts projects add, MCP servers: Network',
      'Review before merging, Approvals to merge, Approvals to merge per team: Source control',
    ]);
    expect(named('main a', 'Network')?.getAttribute('href')).toBe('/settings/network');
    expect(named('main a', 'Source control')?.getAttribute('href')).toBe(
      SOURCE_CONTROL_SETTINGS_PAGE_PATH,
    );
  });

  it('saves the disk and process caps, and keeps the size tiers set on Sandboxes', async () => {
    const path = `/api/organizations/${team.id}/policies`;
    const tiers = { default: { cpus: 2 }, autoApproveMax: { cpus: 4 } };
    const app = await renderApp({
      route: `${general}/policies`,
      mock: { organizationAccount: organizationAccount('owner') },
      respond: ({ pathname }) =>
        pathname === path
          ? json(200, {
              policy: { sandboxResources: { ...tiers, diskBytes: 8 * 1024 ** 3 } },
              instanceDefaults: {},
              affectedProjects: [],
            })
          : undefined,
    });
    const disk = await waitFor(() => input('Disk (GiB)'));
    expect(disk.value).toBe('8');
    typeInto(disk, '');
    typeInto(input('Processes (PIDs)'), '512');
    click(button('Save policies'));
    await waitFor(() => hasText('Policies saved.'));
    expect(app.requests).toContainEqual({
      method: 'PUT',
      path,
      body: { sandboxResources: { ...tiers, pidsLimit: 512 } },
    });
  });

  it('saves only its own fields on the policy as it is when saving, not as it was loaded', async () => {
    // Review of #275: another administrator saves merge rules and a size
    // tier while this page is open; its save must not put the old ones back.
    const path = `/api/organizations/${team.id}/policies`;
    let stored: Record<string, unknown> = {
      approvalsToMerge: 1,
      sandboxResources: { default: { cpus: 2 }, pidsLimit: 256 },
    };
    const app = await renderApp({
      route: `${general}/policies`,
      mock: { organizationAccount: organizationAccount('owner') },
      respond: ({ pathname, method, body }) => {
        if (pathname !== path) return undefined;
        if (method === 'PUT') stored = body as Record<string, unknown>;
        return json(200, { policy: stored, instanceDefaults: {}, affectedProjects: [] });
      },
    });
    await waitFor(() => input('Processes (PIDs)'));
    // Saved elsewhere since the page loaded.
    stored = {
      approvalsToMerge: 3,
      teamApprovalsToMerge: { [team.id]: 4 },
      sandboxResources: { default: { cpus: 4 }, autoApproveMax: { cpus: 6 }, pidsLimit: 256 },
    };
    click(document.querySelector<HTMLInputElement>('input[name="requireHardenedSandbox"]')!);
    typeInto(input('Processes (PIDs)'), '512');
    click(button('Save policies'));
    await waitFor(() => hasText('Policies saved.'));
    const puts = app.requests.filter(({ method }) => method === 'PUT');
    expect(puts).toEqual([
      {
        method: 'PUT',
        path,
        body: {
          approvalsToMerge: 3,
          teamApprovalsToMerge: { [team.id]: 4 },
          sandboxResources: { default: { cpus: 4 }, autoApproveMax: { cpus: 6 }, pidsLimit: 512 },
          requireHardenedSandbox: true,
        },
      },
    ]);
    // Read again right before the write.
    const reads = app.requests.filter(
      ({ method, path: read }) => method === 'GET' && read === path,
    );
    expect(reads.length).toBeGreaterThanOrEqual(2);
  });

  it('keeps a saved disk byte count when the policy is saved unchanged', async () => {
    // From the removed PolicyResourceFields test: GiB text must give back the same bytes.
    const path = `/api/organizations/${team.id}/policies`;
    const sandboxResources = { diskBytes: 1000 * 1024 ** 2 + 7, pidsLimit: 256 };
    const app = await renderApp({
      route: `${general}/policies`,
      mock: { organizationAccount: organizationAccount('owner') },
      respond: ({ pathname }) =>
        pathname === path
          ? json(200, { policy: { sandboxResources }, instanceDefaults: {}, affectedProjects: [] })
          : undefined,
    });
    await waitFor(() => input('Disk (GiB)'));
    click(button('Save policies'));
    await waitFor(() => hasText('Policies saved.'));
    expect(app.requests).toContainEqual({ method: 'PUT', path, body: { sandboxResources } });
  });

  // The approvals to merge moved from Policies to Source control, with these cases.
  it('saves approvals to merge for the organization and per team on Source control', async () => {
    const path = `/api/organizations/${team.id}/policies`;
    const red = { id: '00000000-0000-4000-8000-0000000000a1', name: 'Red team' };
    const gone = '00000000-0000-4000-8000-0000000000a2';
    const app = await renderApp({
      route: SOURCE_CONTROL_SETTINGS_PAGE_PATH,
      mock: { organizationAccount: organizationAccount('admin') },
      respond: ({ method, pathname }) => {
        if (pathname === `/api/organizations/${team.id}/teams`) {
          return json(200, { canManage: true, teams: [{ ...red, members: [], grants: [] }] });
        }
        if (pathname === organizationMergeRulesPath(team.id) && method === 'PUT') {
          return json(200, { policy: {}, instanceDefaults: {}, affectedProjects: [] });
        }
        if (pathname !== path) return undefined;
        // The stored policy names a team deleted since.
        return json(200, {
          policy: { approvalsToMerge: 1, teamApprovalsToMerge: { [gone]: 3 } },
          instanceDefaults: {},
          affectedProjects: [],
        });
      },
    });
    const organization = await waitFor(() => input('Approvals to merge'));
    expect(organization.value).toBe('1');
    const teamField = await waitFor(() => input('Approvals to merge for Red team'));
    typeInto(organization, '2');
    typeInto(teamField, '3');
    click(button('Save merge rules'));
    await waitFor(() => hasText('Merge rules saved.'));
    // The deleted team is dropped; the listed one is saved.
    expect(app.requests).toContainEqual({
      method: 'PUT',
      path: organizationMergeRulesPath(team.id),
      body: { approvalsToMerge: 2, teamApprovalsToMerge: { [red.id]: 3 } },
    });
  });

  it('keeps edits made before the team list arrives on Source control', async () => {
    const red = { id: '00000000-0000-4000-8000-0000000000a3', name: 'Red team' };
    let teamsArrive: () => void = () => undefined;
    const teamsHeld = new Promise<void>((resolve) => {
      teamsArrive = resolve;
    });
    await renderApp({
      route: SOURCE_CONTROL_SETTINGS_PAGE_PATH,
      mock: { organizationAccount: organizationAccount('admin') },
      respond: async ({ pathname }) => {
        if (pathname === `/api/organizations/${team.id}/teams`) {
          await teamsHeld;
          return json(200, { canManage: true, teams: [{ ...red, members: [], grants: [] }] });
        }
        if (pathname !== `/api/organizations/${team.id}/policies`) return undefined;
        return json(200, { policy: {}, instanceDefaults: {}, affectedProjects: [] });
      },
    });
    const organization = await waitFor(() => input('Approvals to merge'));
    typeInto(organization, '4');
    teamsArrive();
    await waitFor(() => input('Approvals to merge for Red team'));
    expect(input('Approvals to merge').value).toBe('4');
  });

  it('renames the deployment organization without a switcher or lifecycle controls', async () => {
    const app = await renderApp({
      route: general,
      mock: { organizationAccount: organizationAccount('owner', true) },
    });
    const name = await waitFor(() => input('Organization name'));
    expect(named('[aria-label="Organization"] a', 'General')).not.toBeNull();
    expect(field('Current organization')).toBeNull();
    expect(named('button', 'Create organization')).toBeNull();
    expect(named('button', 'Delete organization')).toBeNull();
    typeInto(name, 'Release Engineering');
    click(button('Save name'));
    await waitFor(() => {
      expect(hasText('Organization name saved.')).toBe(true);
      expect(input('Organization name').value).toBe('Release Engineering');
      return true;
    });
    expect(app.requests).toContainEqual({
      method: 'PATCH',
      path: organizationPath(team.id),
      body: { name: 'Release Engineering' },
    });
    expect(app.requests.some(({ path }) => path === ORGANIZATIONS_API_PATH)).toBe(false);
  });

  it('shows the saved name with the confirmation before the account query notifies the form', async () => {
    const app = await renderApp({
      route: general,
      mock: { organizationAccount: organizationAccount('owner', true) },
    });
    const name = await waitFor(() => input('Organization name'));
    const cache = app.router.options.context.queryClient.getQueryCache();
    const accountQuery = cache.find({ queryKey: authKeys.me });
    let holdNextBatch = false;
    const unsubscribe = cache.subscribe((event) => {
      if (
        event.query === accountQuery &&
        event.type === 'updated' &&
        event.action.type === 'success'
      ) {
        holdNextBatch = event.action.manual === true;
      }
    });
    let releaseQuery = (): void => undefined;
    const queryHeld = new Promise<void>((resolve) => {
      releaseQuery = resolve;
    });
    notifyManager.setScheduler((notify) => {
      if (holdNextBatch) {
        holdNextBatch = false;
        void queryHeld.then(notify);
      } else {
        defaultScheduler(notify);
      }
    });

    try {
      typeInto(name, ' Release Engineering ');
      click(button('Save name'));
      await waitFor(() => hasText('Organization name saved.'));
      expect(input('Organization name').value).toBe('Release Engineering');
      expect(button('Save name').disabled).toBe(true);
    } finally {
      unsubscribe();
      notifyManager.setScheduler(defaultScheduler);
      await act(() => {
        releaseQuery();
        return queryHeld;
      });
    }

    expect(input('Organization name').value).toBe('Release Engineering');
  });

  it('retains the account erasure confirmation, grace period and cancellation', async () => {
    let deleteAt: string | null = null;
    const dataPath = '/api/auth/me/data';
    const app = await renderApp({
      route: ACCOUNT_DATA_SETTINGS_PATH,
      mock: { organizationAccount: organizationAccount() },
      respond: ({ method, pathname }) => {
        if (method === 'GET' && pathname === dataPath) {
          return json(200, { deleteAt, retention: null, auditMaximumDays: null, exports: [] });
        }
        if (pathname !== `${dataPath}/deletion`) return undefined;
        deleteAt = method === 'PUT' ? '2026-12-20T12:00:00.000Z' : null;
        return noContent();
      },
    });
    click(await waitFor(() => named<HTMLButtonElement>('button', 'Schedule deletion')));
    expect(focused()).toBe(button('Cancel'));
    press(button('Cancel'), 'Escape');
    expect(app.requests.some(({ path }) => path === `${dataPath}/deletion`)).toBe(false);
    click(button('Schedule deletion'));
    click(
      await waitFor(() => named<HTMLButtonElement>('[role="dialog"] button', 'Schedule deletion')),
    );
    await waitFor(() => hasText('Deletion scheduled for'));
    expect(app.requests).toContainEqual({
      method: 'PUT',
      path: `${dataPath}/deletion`,
      body: { confirm: true },
    });
    click(button('Cancel deletion'));
    await waitFor(() => named('button', 'Schedule deletion') !== null);
    expect(app.requests).toContainEqual({
      method: 'DELETE',
      path: `${dataPath}/deletion`,
      body: {},
    });
  });

  it('keeps retention and exports available in Organization Data settings', async () => {
    await renderApp({
      route: ORGANIZATION_DATA_SETTINGS_PATH,
      mock: { organizationAccount: organizationAccount('owner', true) },
      respond: ({ method, pathname }) =>
        method === 'GET' && pathname === `${organizationPath(team.id)}/data`
          ? json(200, {
              deleteAt: null,
              retention: {
                sessions: null,
                attachments: null,
                artifacts: null,
                audit: null,
                usage: null,
              },
              auditMaximumDays: null,
              exports: [],
            })
          : undefined,
    });
    await waitFor(() => hasText('Retention') && hasText('Export data'));
    expect(named('button', 'Schedule deletion')).toBeNull();
  });

  it('offers the deployment organization as the only scoped SAML provider option', async () => {
    const { requests } = await renderApp({
      route: '/settings/sso',
      mock: { organizationAccount: organizationAccount('owner', true) },
      respond: ({ pathname }) =>
        pathname === SAML_PROVIDERS_PATH
          ? json(200, { origin: 'https://app.example.com', providers: [] })
          : undefined,
    });
    click(button('SAML 2.0'));
    click(await waitFor(() => named<HTMLButtonElement>('button', 'Add SAML provider')));
    const scope = await waitFor(() =>
      document.querySelector<HTMLSelectElement>('select[name="organizationId"]'),
    );
    expect(Array.from(scope.options, ({ value }) => value)).toEqual(['', team.id]);
    expect(requests.some(({ path }) => path === '/api/instance/organizations')).toBe(false);
  });

  it('shows a provisioning credential once and lets the owner hide it', async () => {
    const settings = scimSettingsPath(team.id);
    const issued = 'one-time-directory-fixture';
    let enabled = false;
    await renderApp({
      route: `${general}/provisioning`,
      mock: { organizationAccount: organizationAccount('owner') },
      respond: ({ pathname, method }) => {
        if (pathname === settings) {
          return json(200, { enabled, url: 'https://app.example.com/scim', roleMappings: [] });
        }
        if (pathname === `${settings}/credential` && method === 'POST') {
          enabled = true;
          return json(201, { token: issued });
        }
        return undefined;
      },
    });
    const domains = await waitFor(() =>
      field<HTMLInputElement>('Allowed provisioning email domains'),
    );
    expect(domains.readOnly).toBe(true);
    expect(named('button', 'Save domains')).toBeNull();
    click(await waitFor(() => named<HTMLButtonElement>('button', 'Generate credential')));
    click(await waitFor(() => named<HTMLButtonElement>('[role="dialog"] button', 'Generate')));
    await waitFor(() => hasText(issued));
    click(button('Hide credential'));
    expect(hasText(issued)).toBe(false);
    await waitFor(() => named('button', 'Rotate credential'));
  });

  it('saves normalized provisioning domains as an instance administrator', async () => {
    const settings = scimSettingsPath(team.id);
    const path = `${settings}/allowed-domains`;
    const { requests } = await renderApp({
      route: `${general}/provisioning`,
      mock: { organizationAccount: organizationAccount('owner', true) },
      respond: ({ pathname, method }) => {
        if (pathname === settings) {
          return json(200, {
            enabled: false,
            url: 'https://app.example.com/scim',
            roleMappings: [],
            allowedDomains: [],
          });
        }
        if (pathname === path && method === 'PUT') return noContent();
        return undefined;
      },
    });
    const domains = await waitFor(() =>
      field<HTMLInputElement>('Allowed provisioning email domains'),
    );
    typeInto(domains, 'Example.com, example.org');
    click(button('Save domains'));
    await waitFor(() => requests.some((request) => request.path === path));
    expect(requests).toContainEqual({ method: 'PUT', path, body: ['example.com', 'example.org'] });
  });

  it('gives viewers read-only organization settings on mobile', async () => {
    await renderApp({
      route: general,
      mobile: true,
      mock: { organizationAccount: organizationAccount('viewer') },
    });
    const name = await waitFor(() => input('Organization name'));
    expect(name.readOnly).toBe(true);
    expect(named('button', 'Delete organization')).toBeNull();
    click(button('Open navigation'));
    const drawer = await waitFor(() => document.querySelector('[aria-label="Navigation"]'));
    expect(drawer.querySelector('[role="group"][aria-label="Organization"]')).toBeNull();
    expect(named('[aria-label="Navigation"] a', 'Account')).not.toBeNull();
  });
});

describe('members', () => {
  /** Opens the select trigger named `label` and picks the option whose text is `option`. */
  function pickOption(label: string, option: string) {
    const trigger = document.querySelector<HTMLButtonElement>(`button[aria-label^="${label}:"]`);
    if (trigger === null) throw new Error(`Missing select trigger: ${label}`);
    click(trigger);
    const item = [...document.querySelectorAll<HTMLElement>('[role^="menuitem"]')].find(
      (element) => element.textContent.trim() === option,
    );
    if (item === undefined) throw new Error(`Missing option ${option} in ${label}`);
    click(item);
  }

  it('marks a disabled member and keeps their stored role visible', async () => {
    const me = organizationAccount();
    await renderApp({
      route: members,
      mock: {
        organizationAccount: me,
        organizationMembers: sampleMembers(me).map((person) => ({
          ...person,
          disabled: person.userId !== me.id,
        })),
      },
    });
    const active = await waitFor(() =>
      document.querySelector('table[aria-label="Members"] tbody tr'),
    );
    expect(active.textContent).not.toContain('Removed');
    // Deactivated members are listed, read-only, in the Removed view.
    pickOption('Show', 'Removed (1)');
    const disabled = await waitFor(() =>
      [...document.querySelectorAll('table[aria-label="Members"] tbody tr')].find((row) =>
        row.textContent.includes('alex@example.com'),
      ),
    );
    expect(disabled.textContent).toContain('Member');
    expect(disabled.querySelector('.rounded-pill')?.textContent).toBe('Removed');
  });

  it('lists roles and disables demoting the last owner', async () => {
    await renderApp({ route: members, mock: { organizationAccount: organizationAccount() } });
    await waitFor(() => hasText('Last owner'));
    expect(named('button', 'Leave organization')).toBeNull();
    const role = document.querySelector<HTMLButtonElement>(
      'button[aria-label^="Role for"][aria-describedby]',
    );
    expect(role?.disabled).toBe(true);
    expect(
      document.getElementById(role?.getAttribute('aria-describedby') ?? '')?.textContent,
    ).toContain('Assign another owner first');
  });

  it('changes a member role with confirmation', async () => {
    const app = await renderApp({
      route: members,
      mock: { organizationAccount: organizationAccount() },
    });
    await waitFor(() => hasText('alex@example.com'));
    const alex = sampleMembers(organizationAccount())[1];
    if (alex === undefined) throw new Error('Missing member');
    pickOption('Role for alex@example.com', 'Admin');
    click(button('Change role'));
    await waitFor(() => hasText('Role saved for alex@example.com.'));
    expect(named('button', 'Remove alex@example.com')).toBeNull();
    const path = organizationMembersPath(team.id, alex.userId);
    expect(app.requests).toContainEqual({ method: 'PATCH', path, body: { role: 'admin' } });
  });

  it('explains a concurrent last-owner rejection', async () => {
    const me = organizationAccount();
    await renderApp({
      route: members,
      mock: {
        organizationAccount: me,
        organizationMembers: sampleMembers(me).map((person) => ({ ...person, role: 'owner' })),
      },
      respond: ({ method, pathname }) =>
        method === 'PATCH' && pathname === organizationMembersPath(team.id, account.id)
          ? organizationFailure('last_owner')
          : undefined,
    });
    await waitFor(() => hasText('alex@example.com'));
    pickOption(`Role for ${account.email}`, 'Member');
    click(button('Change role'));
    await waitFor(() => hasText('Assign another owner first'));
  });
});

describe('invitations', () => {
  it('creates, copies once and revokes an invitation without returning its URL in the list', async () => {
    const writeText = vi.fn<(value: string) => Promise<void>>().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', Object.create(navigator, { clipboard: { value: { writeText } } }));
    const app = await renderApp({
      route: invitations,
      mock: { organizationAccount: organizationAccount() },
    });
    await waitFor(() => hasText(sampleInvitation.email));
    typeInto(input('Email'), 'sam@example.com');
    typeInto(input('Expires in (hours)'), '24');
    select('Role', 'viewer');
    click(button('Create invitation'));
    await waitFor(() => field('Invitation link') !== null);
    const link = input('Invitation link').value;
    click(button('Copy link'));
    await waitFor(() => hasText('Invitation link copied.'));
    expect(writeText).toHaveBeenCalledWith(link);
    expect(new URL(link).hash.length).toBe(44);
    click(button('Done'));
    expect(field('Invitation link')).toBeNull();
    await waitFor(() => hasText('revoked'));
    click(button('Revoke invitation for sam@example.com'));
    click(button('Revoke invitation'));
    await waitFor(() => hasText('Invitation revoked.'));
    expect(app.requests).toContainEqual({
      path: organizationInvitationsPath(team.id),
      method: 'POST',
      body: { email: 'sam@example.com', role: 'viewer', expiresInHours: 24 },
    });
    expect(document.body.textContent).not.toContain(link);
  });

  it('prevents an admin from issuing, revoking or replacing owner invitations', async () => {
    await renderApp({
      route: invitations,
      mock: {
        organizationAccount: organizationAccount('admin'),
        organizationInvitations: [{ ...sampleInvitation, role: 'owner' }],
      },
    });
    await waitFor(() => hasText(sampleInvitation.email));
    typeInto(input('Email'), sampleInvitation.email);
    expect(button('Create invitation').disabled).toBe(true);
    expect(named('button', `Revoke invitation for ${sampleInvitation.email}`)).toBeNull();
    expect(document.querySelector('option[value="owner"]')).toBeNull();
    expect(hasText('Only an owner or instance administrator')).toBe(true);
  });

  it('denies a direct invitation list visit by a viewer without fetching the list', async () => {
    const app = await renderApp({
      route: invitations,
      mock: { organizationAccount: organizationAccount('viewer') },
    });
    expect(hasText('Admin access or higher is required.')).toBe(true);
    expect(app.requests.some(({ path }) => path === organizationInvitationsPath(team.id))).toBe(
      false,
    );
  });
});

describe('invitation acceptance', () => {
  it('logs in an existing account and accepts using the fragment token in JSON', async () => {
    const app = await renderApp({ route: invite, authenticated: false });
    await waitFor(() => field('Password') !== null);
    typeInto(input('Password'), 'fixture password');
    click(button('Log in'));
    await waitFor(() => named('button', 'Accept invitation') !== null);
    click(button('Accept invitation'));
    await waitFor(() => app.router.state.location.pathname === '/');
    expect(app.requests).toContainEqual({
      method: 'POST',
      path: INVITATION_PREVIEW_PATH,
      body: { token: sampleInvitationToken },
    });
    expect(app.requests).toContainEqual({
      method: 'POST',
      path: INVITATION_ACCEPT_PATH,
      body: { token: sampleInvitationToken },
    });
    expect(app.requests.every(({ path }) => !path.includes(sampleInvitationToken))).toBe(true);
  });

  it('registers a new account with the invited email and role', async () => {
    const app = await renderApp({
      route: invite,
      authenticated: false,
      mock: {
        invitationPreview: {
          ...sampleInvitationPreview,
          email: 'new@example.com',
          accountExists: false,
        },
      },
    });
    await waitFor(() => field('Create password') !== null);
    typeInto(input('Create password'), 'fixture password');
    click(button('Create account and join'));
    await waitFor(() => app.router.state.location.pathname === '/');
    expect(app.requests).toContainEqual({
      method: 'POST',
      path: INVITATION_REGISTER_PATH,
      body: { token: sampleInvitationToken, password: 'fixture password' },
    });
  });

  it.each([
    ['invitation_not_found', 'invitation link is invalid'],
    ['invitation_expired', 'invitation has expired'],
    ['invitation_revoked', 'invitation was revoked'],
    ['invitation_used', 'invitation has already been used'],
  ] as const)('shows %s on a validly formed link', async (invitationError, message) => {
    await renderApp({ route: invite, authenticated: false, mock: { invitationError } });
    await waitFor(() => hasText(message));
    expect(named('button', 'Accept invitation')).toBeNull();
  });

  it('rejects a malformed fragment before calling preview', async () => {
    const app = await renderApp({ route: '/invite#invalid', authenticated: false });
    expect(hasText('invitation link is invalid')).toBe(true);
    expect(app.requests.some(({ path }) => path === INVITATION_PREVIEW_PATH)).toBe(false);
  });

  it('shows email mismatch and lets the user sign out without losing the invitation', async () => {
    const app = await renderApp({
      route: invite,
      mock: {
        organizationAccount: { ...organizationAccount(), email: 'uninvited@example.com' },
      },
    });
    await waitFor(() => hasText('for a different email'));
    expect(named('button', 'Accept invitation')).toBeNull();
    click(button('Sign out'));
    await waitFor(() => field('Password') !== null);
    expect(app.router.state.location.hash).toBe(sampleInvitationToken);
    expect(app.requests.some(({ path }) => path === INVITATION_ACCEPT_PATH)).toBe(false);
  });

  it.each([
    ['invitation_revoked', 'invitation was revoked'],
    ['invitation_expired', 'invitation has expired'],
    ['invitation_used', 'invitation has already been used'],
    ['already_member', 'already a member'],
  ] as const)('handles %s after a successful preview', async (code, message) => {
    await renderApp({
      route: invite,
      respond: ({ pathname }) =>
        pathname === INVITATION_ACCEPT_PATH ? organizationFailure(code) : undefined,
    });
    await waitFor(() => named('button', 'Accept invitation') !== null);
    click(button('Accept invitation'));
    await waitFor(() => hasText(message));
    expect(named('button', 'Accept invitation')).toBeNull();
  });

  it('offers login when registration races with account creation', async () => {
    await renderApp({
      route: invite,
      authenticated: false,
      mock: { invitationPreview: { ...sampleInvitationPreview, accountExists: false } },
      respond: ({ pathname }) =>
        pathname === INVITATION_REGISTER_PATH ? organizationFailure('account_exists') : undefined,
    });
    await waitFor(() => field('Create password') !== null);
    typeInto(input('Create password'), 'fixture password');
    click(button('Create account and join'));
    await waitFor(() => hasText('This email already has an account'));
    expect(field('Password')).not.toBeNull();
    expect(field('Create password')).toBeNull();
  });
});

describe('read-only project sessions', () => {
  it('uses the viewer role of the deployment organization', async () => {
    const app = await renderApp({
      route: `/sessions/${workerBySlug('elf-run').summary.id}`,
      mock: {
        organizationAccount: organizationAccount('viewer'),
        sampleProject: { ...projectRecord(), organizationId: team.id },
      },
    });
    await waitFor(() => hasText('Read-only session. Member access or higher is required.'));
    expect(document.querySelector('textarea')).toBeNull();
    expect(named('button', 'Files')).toBeNull();
    expect(named('button', 'Browser')).toBeNull();
    expect(app.requests.some(({ path }) => path.includes('/workspace/'))).toBe(false);
  });
});

describe('read-only orchestrator', () => {
  const project = { ...projectRecord(), organizationId: team.id };
  const route = `/projects/${project.id}/orchestrator`;
  const organizationAccountFixture = organizationAccount('viewer');

  it('does not reserve a conversation when a viewer opens an empty project orchestrator', async () => {
    const app = await renderApp({
      route,
      mock: { organizationAccount: organizationAccountFixture, sampleProject: project },
    });
    await waitFor(() => hasText('No active orchestrator'));
    expect(document.querySelector('textarea')).toBeNull();
    expect(
      app.requests.some(({ method, path }) => method === 'POST' && path.includes('/orchestrator')),
    ).toBe(false);
  });

  it('keeps history available without exposing controls that change the conversation', async () => {
    await renderApp({
      route,
      mock: {
        organizationAccount: organizationAccountFixture,
        sampleProject: project,
        orchestrator: 'active',
      },
    });
    await waitFor(() => hasText('Read-only session. Member access or higher is required.'));
    expect(named('button', 'History')).not.toBeNull();
    expect(named('button', 'Clear')).toBeNull();
    expect(document.querySelector('textarea')).toBeNull();
  });
});

describe('settings permissions', () => {
  it('shows consumption and saves organization limits on the shared settings page', async () => {
    const path = budgetUsagePath(team.id);
    const saved = `${path}/limits/organization/${team.id}`;
    const limits = {
      monthlyTokens: 100,
      monthlyUsd: null,
      dailyTokens: null,
      dailyUsd: null,
      softPercent: 80,
      concurrentSessions: 4,
      concurrentSandboxes: 4,
    };
    const insights = usageInsights({ preset: '30d' });
    const app = await renderApp({
      route: BUDGETS_SETTINGS_PAGE_PATH,
      mock: { organizationAccount: organizationAccount('admin') },
      respond: ({ pathname, method }) => {
        if (pathname === usageInsightsPath(team.id) && method === 'GET')
          return json(200, {
            ...insights,
            rates: null,
            targets: [
              {
                scope: 'organization',
                id: team.id,
                label: team.name,
                limits,
                activeSessions: 1,
                activeSandboxes: 1,
                windows: null,
              },
            ],
          });
        if (pathname === saved && method === 'PUT') return noContent();
        return undefined;
      },
    });
    await waitFor(() => field('Tokens a month') !== null);
    expect(hasText('1 active session · 1 active sandbox')).toBe(true);
    expect(named('a', 'Monthly ledger')?.getAttribute('href')).toContain(`${path}/export`);
    typeInto(input('Tokens a month'), '125');
    click(button('Save limits'));
    await waitFor(() =>
      app.requests.some(({ path, method }) => path === saved && method === 'PUT'),
    );
    expect(app.requests).toContainEqual({
      path: saved,
      method: 'PUT',
      body: { ...limits, monthlyTokens: 125, rates: null, timeZone: insights.timeZone },
    });
  });

  it('shows personal and organization settings to an organization admin', async () => {
    await renderApp({
      route: general,
      mock: { organizationAccount: organizationAccount('admin') },
    });
    const links = 'nav[aria-label="Settings sections"] a';
    for (const label of [
      'Agent accounts',
      'Tokens',
      'Notifications',
      'People',
      'Usage and budgets',
      'Audit log',
      'Source control',
    ]) {
      expect(named(links, label)).not.toBeNull();
    }
    for (const label of ['Sign-in', 'Agents and models']) {
      expect(named(links, label)).toBeNull();
    }
  });

  it.each([
    ['/settings/sso', [SSO_OPTIONS_PATH, SSO_PROVIDERS_PATH]],
    ['/settings/model-routing', [MODEL_ROUTING_SETTINGS_PATH]],
  ] as const)('protects the direct %s route from organization admins', async (route, paths) => {
    const app = await renderApp({
      route,
      mock: { organizationAccount: organizationAccount('admin') },
    });
    expect(app.requests.some(({ path }) => paths.some((restricted) => restricted === path))).toBe(
      false,
    );
    expect(hasText('Only an admin')).toBe(true);
  });

  it.each([
    ['notifications', 'Notifications', 'notifications/chat'],
    ['issue-tracker', 'Issue tracker', 'issue-tracker'],
    ['webhooks', 'Webhooks', 'webhooks'],
  ] as const)(
    'protects the project %s tab from members opening it directly',
    async (tab, label, endpoint) => {
      const project = { ...projectRecord(), organizationId: team.id };
      const app = await renderApp({
        route: `/?settings=${project.id}&settingsTab=${tab}`,
        mock: { organizationAccount: organizationAccount('member'), sampleProject: project },
      });
      await waitFor(() => hasText('Admin access or higher is required.'));
      expect(named('[role="dialog"] nav a', label)).toBeNull();
      expect(
        app.requests.some(({ path }) => path === `/api/projects/${project.id}/${endpoint}`),
      ).toBe(false);
    },
  );
});

describe('organization environment', () => {
  const path = organizationSecretsPath(team.id);
  const shared = [{ name: 'BUILD_MODE', set: true, updatedAt: '2026-12-11T18:00:00.000Z' }];

  it('lets an admin write a Vault reference in Secrets', async () => {
    const app = await renderApp({
      route: `${general}/secrets`,
      mock: { organizationAccount: organizationAccount('admin') },
      respond: ({ pathname, method }) => {
        if (pathname === path && method === 'GET') return json(200, shared);
        if (pathname === `${path}/FROM_VAULT` && method === 'PUT') {
          return json(200, { ...shared[0], name: 'FROM_VAULT' });
        }
        return undefined;
      },
    });
    await waitFor(() => hasText('BUILD_MODE'));
    expect(named('nav a', 'Secrets')).not.toBeNull();
    click(button('Add variable'));
    typeInto(input('Name'), 'FROM_VAULT');
    select('Source', 'vault');
    typeInto(input('Secret path'), 'build/config');
    typeInto(input('Field key'), 'mode');
    click(button('Save variable'));
    await waitFor(() =>
      app.requests.some(
        ({ method, path: requested }) => method === 'PUT' && requested === `${path}/FROM_VAULT`,
      ),
    );
    expect(app.requests).toContainEqual({
      method: 'PUT',
      path: `${path}/FROM_VAULT`,
      body: { reference: { provider: 'vault', path: 'build/config', key: 'mode' } },
    });
  });

  it('shows inherited names and project overrides to members without write controls', async () => {
    const project = { ...projectRecord(), organizationId: team.id };
    const environment = `/api/projects/${project.id}/environment`;
    await renderApp({
      route: `/?settings=${project.id}&settingsTab=environment`,
      mock: { organizationAccount: organizationAccount('member'), sampleProject: project },
      respond: ({ pathname }) => {
        if (pathname === environment || pathname === `${environment}/inherited`)
          return json(200, shared);
        return undefined;
      },
    });
    await waitFor(() => hasText('Overridden by project'));
    expect(hasText('Inherited from the organization')).toBe(true);
    expect(named('button', 'Add variable')).toBeNull();
    expect(named('button', 'Replace BUILD_MODE')).toBeNull();
  });
});
