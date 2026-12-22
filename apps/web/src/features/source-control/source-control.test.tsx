// @vitest-environment jsdom
import {
  buildGitHubAppManifest,
  defaultGitHubAppName,
  GITHUB_APP_MANIFEST_PATH,
  GITLAB_APPLICATIONS_PATH,
  gitLabAuthorizePath,
  INSTANCE_REPOSITORY_GRANTS_PATH,
  instanceRepositoryGrantPath,
  MergeRulesSchema,
  organizationMergeRulesPath,
  organizationRepositoryGrantsPath,
  SOURCE_CONTROL_CALLBACK_ERROR_CODES,
  SOURCE_CONTROL_CONNECTIONS_PATH,
  SOURCE_CONTROL_OPTIONS_PATH,
  SOURCE_CONTROL_SETTINGS_PAGE_PATH,
  SourceControlConnectionSchema,
  sourceControlCheckPath,
  sourceControlConnectionPath,
  sourceControlRepositoriesPath,
  sourceControlSettingsUrl,
  type SourceControlConnection,
  withMergeRules,
} from '@app/protocol';
import { defaultScheduler, focusManager, notifyManager } from '@tanstack/react-query';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  field,
  hasText,
  named,
  renderApp,
  settle,
  typeInto,
  waitFor,
  type RenderAppOptions,
  type RenderedApp,
} from '../../../test/app';
import { button, cleanup, click, focused, press } from '../../../test/dom';
import { account } from '../../../test/fixtures/v2/auth/account.ts';
import { organizationAccount, team } from '../../../test/fixtures/v2/organizations/data.ts';
import { missingKeySteps } from '../../../test/fixtures/v2/project-settings/dom.ts';
import type { MockRequest, MockResponse } from '../../../test/fixtures/v2/contracts.ts';
import { json, noContent } from '../../../test/fixtures/v2/responses.ts';
import { fixtureId } from '../../../test/fixtures/v2/shared/ids.ts';
import {
  GITHUB_APP_ID,
  GITHUB_PENDING_ID,
  GITLAB_PENDING_ID,
  SOURCE_CONTROL_ORIGIN,
  SOURCE_CONTROL_STATE,
  sourceControlConnections,
  sourceControlOptions,
} from '../../../test/fixtures/v2/source-control/data.ts';
import {
  NEW_SOURCE_CONTROL_ID,
  sourceControlError,
} from '../../../test/fixtures/v2/source-control/fixtures.ts';
import {
  ADMIN_REQUIRED_TEXT,
  browserNavigation,
  gitHubManifestFormUrl,
  MISSING_ROUTES_TEXT,
} from './api';
import { callbackErrorText } from './format';
import { sourceControlKeys } from './queries';
import { validateSourceControlSearch } from './routes';

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  focusManager.setFocused(undefined);
});

const PAGE = SOURCE_CONTROL_SETTINGS_PAGE_PATH;

/** A secret typed in the tests; it must not be kept anywhere after it is sent. */
const SECRET = 'gloas-0123456789abcdef';
const GITLAB_AUTHORIZATION_FAILURE =
  'gitlab.com is registered, but its authorization could not start: Limit reached: 10 flows started and not finished Use “Authorize on GitLab” in its row to try again.';

/** The samples without the gitlab.com application, so gitlab.com can be connected. */
const withoutGitLabCom = sourceControlConnections.filter(
  (connection) => connection.id !== GITLAB_PENDING_ID,
);

/**
 * Opens the page and waits until it left its loading state.
 *
 * @param options - Other `renderApp` options.
 * @returns The app.
 */
async function openPage(options: Partial<RenderAppOptions> = {}): Promise<RenderedApp> {
  const app = await renderApp({ route: PAGE, ...options });
  await waitFor(() => document.querySelector('[aria-label="Loading connections"]') === null);
  return app;
}

/**
 * The row of a connection by its name.
 *
 * @param name - The connection's display name.
 * @returns The list item.
 */
function card(name: string): HTMLElement {
  const item = Array.from(
    document.querySelectorAll<HTMLElement>('ul[aria-label="Connections"] > li'),
  ).find((entry) => entry.querySelector('h4')?.textContent === name);
  if (item === undefined) throw new Error(`No connection named ${name}`);
  return item;
}

/**
 * A field by its label.
 *
 * @param label - The label's text.
 * @returns The input.
 */
function input(label: string): HTMLInputElement {
  const element = field<HTMLInputElement>(label);
  if (element === null) throw new Error(`No field ${label}`);
  return element;
}

/**
 * The requests sent to a path with a method.
 *
 * @param app - The app.
 * @param method - HTTP method.
 * @param path - URL path.
 * @returns Their bodies.
 */
function sent(app: RenderedApp, method: string, path: string): unknown[] {
  return app.requests
    .filter((request) => request.method === method && request.path === path)
    .map((request) => request.body);
}

/**
 * Holds the next read of the connection list (a refresh when the tab comes
 * back into focus) until released, then answers it with the list as it was
 * before: an older read that arrives late.
 *
 * @returns `respond` for `renderApp`, `start` to trigger that read, and
 *   `release` to answer it.
 */
function lateListRead(): {
  respond: (request: MockRequest) => Promise<MockResponse | undefined>;
  start: () => void;
  release: () => void;
} {
  let armed = false;
  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    respond: async (request) => {
      if (
        !armed ||
        request.method !== 'GET' ||
        request.pathname !== SOURCE_CONTROL_CONNECTIONS_PATH
      ) {
        return undefined;
      }
      armed = false;
      const before = json(200, withoutGitLabCom);
      await held;
      return before;
    },
    start: () => {
      armed = true;
      act(() => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
    },
    release: () => {
      release();
    },
  };
}

/**
 * Everything a storage holds, as text.
 *
 * @param storage - `localStorage` or `sessionStorage`.
 * @returns Its entries, one `key=value` per line.
 */
function storageText(storage: Storage): string {
  return Array.from({ length: storage.length }, (_, index) => {
    const key = storage.key(index) ?? '';
    return `${key}=${storage.getItem(key) ?? ''}`;
  }).join('\n');
}

/**
 * A copy of a sample connection with another id.
 *
 * @param n - Its number.
 * @returns The connection.
 */
function copyOfApp(n: number): SourceControlConnection {
  const app = sourceControlConnections.find((connection) => connection.id === GITHUB_APP_ID);
  if (app === undefined) throw new Error('No sample App');
  return SourceControlConnectionSchema.parse({
    ...app,
    id: fixtureId(71, n),
    displayName: `App ${String(n)}`,
  });
}

describe('the entry point', () => {
  it('opens Source control from the settings navigation for admins', async () => {
    const app = await renderApp({ route: '/' });
    click(named<HTMLButtonElement>('nav button', 'Settings')!);
    click(await waitFor(() => named('nav[aria-label="Settings sections"] a', 'Source control')));
    await waitFor(() => app.router.state.location.pathname === PAGE);
    await waitFor(() => document.querySelector('ul[aria-label="Connections"]'));
    const sections = document.querySelector('nav[aria-label="Settings sections"]');
    expect(named('nav[aria-label="Settings sections"] a', 'Source control')).not.toBeNull();
    expect(sections?.querySelector('a[aria-current="page"]')?.textContent).toBe('Source control');
    expect(document.querySelector('h1')?.textContent).toBe('Settings');
    expect(document.querySelector('main h2')?.textContent).toBe('Source control');
  });

  it.each([
    ['an account that is not an admin', { ...account, admin: false }],
    [
      'a server from before source control (no admin field)',
      { id: account.id, email: account.email },
    ],
  ])('hides it from %s', async (_case, me) => {
    const { router } = await renderApp({
      route: '/',
      respond: (request) => (request.pathname === '/api/auth/me' ? json(200, me) : undefined),
    });
    click(named<HTMLButtonElement>('nav button', 'Settings')!);
    await waitFor(() => router.state.location.pathname === '/settings');
    expect(named('nav[aria-label="Settings sections"] a', 'Source control')).toBeNull();
  });

  it('shows it to an organization admin, for the merge rules, and not to a member', async () => {
    for (const [role, shown] of [
      ['admin', true],
      ['member', false],
    ] as const) {
      const { router } = await renderApp({
        route: '/',
        mock: { organizationAccount: organizationAccount(role) },
      });
      click(named<HTMLButtonElement>('nav button', 'Settings')!);
      await waitFor(() => router.state.location.pathname === '/settings');
      expect(named('nav[aria-label="Settings sections"] a', 'Source control') !== null).toBe(shown);
      cleanup();
    }
  });

  it('is in the phone drawer, which closes on the way to the page', async () => {
    const app = await renderApp({ route: '/', mobile: true });
    click(named<HTMLButtonElement>('button', 'Open navigation')!);
    const drawer = await waitFor(() =>
      document.querySelector('[role="dialog"][aria-label="Navigation"]'),
    );
    click(named<HTMLButtonElement>('[aria-label="Navigation"] button', 'Settings')!);
    await waitFor(() => app.router.state.location.pathname === '/settings');
    await waitFor(() => !drawer.isConnected);
    click(named<HTMLButtonElement>('button', 'Open navigation')!);
    const sourceControl = await waitFor(() =>
      named('nav[aria-label="Settings sections"] a', 'Source control'),
    );
    const settingsDrawer = sourceControl.closest('[role="dialog"]')!;
    click(sourceControl);
    await waitFor(() => app.router.state.location.pathname === PAGE);
    await waitFor(() => !settingsDrawer.isConnected);
    await waitFor(() => document.querySelector('ul[aria-label="Connections"]'));
    expect(document.querySelector('h1')?.textContent).toBe('Settings');
  });
});

describe('the page states', () => {
  it('shows a spinner while the connections load', async () => {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await renderApp({
      route: PAGE,
      respond: async (request) => {
        if (request.pathname === SOURCE_CONTROL_CONNECTIONS_PATH) await held;
        return undefined;
      },
    });
    expect(document.querySelector('[role="img"][aria-label="Loading connections"]')).not.toBeNull();
    release();
    await waitFor(() => document.querySelector('ul[aria-label="Connections"]'));
    expect(hasText('5 connections')).toBe(true);
  });

  it('explains a failed load and loads again on Retry', async () => {
    let fail = true;
    const app = await openPage({
      respond: (request) =>
        fail && request.pathname === SOURCE_CONTROL_CONNECTIONS_PATH
          ? sourceControlError('internal', 'Service temporarily unavailable')
          : undefined,
    });
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe(
      'Could not load the connections: Service temporarily unavailable',
    );
    fail = false;
    click(button('Retry'));
    await waitFor(() => document.querySelector('ul[aria-label="Connections"]'));
    expect(sent(app, 'GET', SOURCE_CONTROL_CONNECTIONS_PATH)).toHaveLength(2);
  });

  it('says when the server has no source control routes, and offers nothing to connect', async () => {
    await openPage({ mock: { sourceControlState: 'missing' } });
    expect(hasText(MISSING_ROUTES_TEXT)).toBe(true);
    expect(named('button', 'Connect GitHub')).toBeNull();
    expect(named('button', 'Retry')).toBeNull();
  });

  it('tells an account the server refuses that only an admin manages source control', async () => {
    await openPage({ mock: { sourceControlState: 'forbidden' } });
    expect(hasText(ADMIN_REQUIRED_TEXT)).toBe(true);
    expect(named('button', 'Connect GitHub')).toBeNull();
  });

  it('asks nothing of the server for an account that is not an admin', async () => {
    const app = await openPage({
      respond: (request) =>
        request.pathname === '/api/auth/me' ? json(200, { ...account, admin: false }) : undefined,
    });
    await waitFor(() => hasText(ADMIN_REQUIRED_TEXT));
    expect(app.requests.some((request) => request.path.startsWith('/api/source-control'))).toBe(
      false,
    );
  });

  it('shows the empty state with both connect buttons', async () => {
    await openPage({ mock: { sourceControlConnections: [] } });
    expect(hasText('0 connections')).toBe(true);
    expect(
      hasText(
        'No source control connected yet. Connect GitHub or GitLab so workers can clone, push and open pull requests.',
      ),
    ).toBe(true);
    expect(button('Connect GitHub').disabled).toBe(false);
    expect(button('Connect GitLab').disabled).toBe(false);
    expect(hasText(`Providers send you back to ${SOURCE_CONTROL_ORIGIN}`)).toBe(true);
  });

  it('turns connecting off without an encryption key, and says where the key goes', async () => {
    await openPage({ mock: { sourceControlEncryption: false } });
    expect(
      hasText(
        'This server has no encryption key (ORCH_ENVIRONMENT_KEY), so it cannot store a connection’s secrets: connecting is off.',
      ),
    ).toBe(true);
    const banner = Array.from(document.querySelectorAll('[role="status"]')).find((element) =>
      element.textContent.includes('ORCH_ENVIRONMENT_KEY'),
    );
    expect(banner).toBeDefined();
    expect(missingKeySteps(banner!)).toEqual([]);
    expect(button('Connect GitHub').disabled).toBe(true);
    expect(button('Connect GitLab').disabled).toBe(true);
  });

  it('tells how to open secrets sealed with another key: rotation with a key, restoring without', async () => {
    const unreadable = SourceControlConnectionSchema.parse({
      ...copyOfApp(1),
      status: 'error',
      statusReason: 'key_unavailable',
    });
    await openPage({ mock: { sourceControlConnections: [unreadable] } });
    expect(hasText('If you put that key back since, use Check now.')).toBe(true);
    expect(hasText('to ORCH_ENVIRONMENT_PREVIOUS_KEYS')).toBe(true);
    expect(button('Check App 1 now').disabled).toBe(false);
    cleanup();
    await openPage({
      mock: { sourceControlConnections: [unreadable], sourceControlEncryption: false },
    });
    expect(hasText('is missing, or is not the one that sealed them')).toBe(true);
    expect(hasText('put back the key it used')).toBe(true);
  });

  it('turns connecting off at the limit, not counting the environment’s App', async () => {
    const twenty = Array.from({ length: 20 }, (_, index) => copyOfApp(index + 1));
    const environmentApp = sourceControlConnections[0];
    if (environmentApp === undefined) throw new Error('No sample');
    await openPage({ mock: { sourceControlConnections: [environmentApp, ...twenty.slice(1)] } });
    expect(button('Connect GitHub').disabled).toBe(false);
    cleanup();
    await openPage({ mock: { sourceControlConnections: twenty } });
    expect(hasText('20 of 20 connections: remove one to connect another.')).toBe(true);
    expect(button('Connect GitHub').disabled).toBe(true);
  });

  it('offers no button for a provider or a connect method it does not know, and lists an unknown provider’s connection', async () => {
    const options = sourceControlOptions();
    const future = SourceControlConnectionSchema.parse({
      ...copyOfApp(1),
      provider: 'forgejo',
      displayName: 'codeberg.org',
      capabilities: ['repository_fetch', 'merge_queue'],
      limitations: [],
      status: 'error',
      statusReason: 'quota_exceeded',
      statusMessage: 'The instance is over its quota.',
      details: { provider: 'forgejo' },
    });
    await openPage({
      mock: { sourceControlConnections: [future] },
      respond: (request) =>
        request.pathname === SOURCE_CONTROL_OPTIONS_PATH
          ? json(200, {
              ...options,
              providers: [
                ...options.providers.map((provider) =>
                  provider.provider === 'github'
                    ? { ...provider, connectMethod: 'device_flow' }
                    : provider,
                ),
                {
                  provider: 'forgejo',
                  label: 'Forgejo',
                  vcs: 'git',
                  capabilities: ['repository_fetch'],
                  defaultBaseUrl: 'https://codeberg.org',
                  connectMethod: 'app_password',
                },
              ],
            })
          : undefined,
    });
    expect(named('button', 'Connect GitHub')).toBeNull();
    expect(named('button', 'Connect Forgejo')).toBeNull();
    expect(named('button', 'Connect GitLab')).not.toBeNull();
    const row = card('codeberg.org');
    expect(row.textContent).toContain('forgejo · ');
    expect(row.textContent).toContain('The instance is over its quota.');
    expect(row.textContent).not.toContain('said:');
    expect(
      Array.from(row.querySelectorAll('ul[aria-label="Capabilities"] li')).map(
        (item) => item.textContent,
      ),
    ).toEqual(['Clone and fetch']);
    expect(row.querySelector('ul[aria-label="Installations"]')).toBeNull();
  });
});

describe('the merge rules', () => {
  const path = `/api/organizations/${team.id}/policies`;
  const rulesPath = organizationMergeRulesPath(team.id);

  /**
   * Opens the page with an organization policy the server keeps.
   *
   * @param policy - The saved policy.
   * @param me - The signed-in account.
   * @param changedElsewhere - What another page saved since this one read the policy.
   * @returns The app.
   */
  function withPolicy(
    policy: Record<string, unknown>,
    me = organizationAccount('owner', true),
    changedElsewhere: Record<string, unknown> = {},
  ): Promise<RenderedApp> {
    let stored = policy;
    return openPage({
      mock: { organizationAccount: me },
      respond: ({ pathname, method, body }) => {
        if (pathname === rulesPath && method === 'PUT') {
          // As the server does: the merge fields replaced, the rest as stored.
          stored = withMergeRules({ ...stored, ...changedElsewhere }, MergeRulesSchema.parse(body));
        } else if (pathname !== path) return undefined;
        return json(200, { policy: stored, instanceDefaults: {}, affectedProjects: [] });
      },
    });
  }

  const review = () =>
    document.querySelector<HTMLInputElement>('input[name="requireReview"]') ?? undefined;

  it('shows the saved rules under the connections', async () => {
    await withPolicy({ requirePullRequestReview: true, approvalsToMerge: 1 });
    const approvals = await waitFor(() => field<HTMLInputElement>('Approvals to merge'));
    expect(approvals.value).toBe('1');
    expect(review()?.checked).toBe(true);
    const groups = Array.from(document.querySelectorAll('main section[aria-labelledby] > h3')).map(
      (title) => title.textContent,
    );
    expect(groups.indexOf('Connections')).toBe(0);
    expect(groups.at(-1)).toBe('Merge rules');
  });

  it('saves the two merge fields only, never the rest of the policy', async () => {
    const app = await withPolicy({
      allowedAgents: ['claude-code'],
      requirePullRequestReview: true,
      approvalsToMerge: 1,
    });
    typeInto(await waitFor(() => field<HTMLInputElement>('Approvals to merge')), '2');
    click(review()!);
    click(button('Save merge rules'));
    await waitFor(() => hasText('Merge rules saved.'));
    expect(app.requests.filter(({ method }) => method === 'PUT')).toEqual([
      { method: 'PUT', path: rulesPath, body: { approvalsToMerge: 2 } },
    ]);
    expect(field<HTMLInputElement>('Approvals to merge')?.value).toBe('2');
    // One number for the organization: no number per team, and no read of the teams.
    expect(document.querySelector('input[name^="teamApprovals:"]')).toBeNull();
    expect(hasText('A project can ask for more, never fewer.')).toBe(true);
    expect(app.requests.some((request) => request.path.endsWith('/teams'))).toBe(false);
  });

  it('does not write back the policy it read when another page saved since', async () => {
    const app = await withPolicy(
      { approvalsToMerge: 1, allowedAgents: ['claude-code'] },
      undefined,
      {
        maxApprovalMode: 'auto',
      },
    );
    typeInto(await waitFor(() => field<HTMLInputElement>('Approvals to merge')), '3');
    click(button('Save merge rules'));
    await waitFor(() => hasText('Merge rules saved.'));
    // Only its own fields leave the browser: nothing it read is sent again.
    expect(app.requests.filter(({ method }) => method === 'PUT')).toEqual([
      { method: 'PUT', path: rulesPath, body: { approvalsToMerge: 3 } },
    ]);
    expect(field<HTMLInputElement>('Approvals to merge')?.value).toBe('3');
  });

  it('refuses a number of approvals above the most a policy takes, and says which field', async () => {
    await withPolicy({});
    typeInto(await waitFor(() => field<HTMLInputElement>('Approvals to merge')), '11');
    const form = document.querySelector<HTMLFormElement>('form:has(input[name="requireReview"])');
    form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => hasText('Check approvalsToMerge.'));
    expect(hasText('Merge rules saved.')).toBe(false);
  });

  it('offers the rules to an organization admin who does not manage the connections', async () => {
    await withPolicy({ approvalsToMerge: 2 }, organizationAccount('admin'));
    expect((await waitFor(() => field<HTMLInputElement>('Approvals to merge'))).value).toBe('2');
    expect(hasText(ADMIN_REQUIRED_TEXT)).toBe(true);
    expect(named('button', 'Connect GitHub')).toBeNull();
  });

  it('shows no merge rules to a member', async () => {
    const app = await withPolicy({ approvalsToMerge: 2 }, organizationAccount('member'));
    await waitFor(() => hasText(ADMIN_REQUIRED_TEXT));
    expect(field('Approvals to merge')).toBeNull();
    expect(app.requests.some((request) => request.path === path)).toBe(false);
  });
});

describe('the connections', () => {
  it('groups, filters, authorizes and revokes repositories for the current organization', async () => {
    const organization = { id: fixtureId(7, 1), name: 'Acme', slug: 'acme', role: 'owner' };
    const connection = sourceControlConnections.find(({ id }) => id === GITHUB_APP_ID)!;
    const inventory = [
      'acme/front',
      'acme/back',
      ...Array.from({ length: 8 }, (_, index) => `acme/tool-${index}`),
    ];
    const grant = {
      id: fixtureId(8, 1),
      organizationId: organization.id,
      connectionId: connection.id,
      connectionIdentity: 'test-identity',
      stale: false,
      pattern: 'acme/back',
      createdBy: account.email,
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    let active = [grant];
    const app = await openPage({
      mock: { sourceControlConnections: [connection] },
      respond: (request) => {
        if (request.pathname === '/api/auth/me')
          return json(200, { ...account, currentOrganization: organization });
        if (request.pathname === sourceControlRepositoriesPath(connection.id))
          return json(200, { repositories: inventory, truncated: false });
        if (request.pathname === organizationRepositoryGrantsPath(organization.id))
          return json(200, active);
        if (request.pathname === INSTANCE_REPOSITORY_GRANTS_PATH) {
          const next = { ...grant, id: fixtureId(8, 2), pattern: 'acme/front' };
          active = [...active, next];
          return json(201, next);
        }
        if (request.pathname === instanceRepositoryGrantPath(grant.id)) {
          active = active.filter(({ id }) => id !== grant.id);
          return noContent();
        }
        return undefined;
      },
    });
    const row = card(connection.displayName);
    await waitFor(() => row.textContent.includes('Not authorized (9)'));
    expect(row.textContent).toContain('Authorized (1)');
    expect(
      row.querySelector('a[href*="/settings/installations/"]')?.getAttribute('href'),
    ).toContain('github.com');
    expect(row.textContent).toContain('Add repositories on GitHub');
    const search = row.querySelector<HTMLInputElement>('input[type="search"]')!;
    typeInto(search, 'front');
    await waitFor(() => row.textContent.includes('No matches'));
    expect(row.textContent).not.toContain('acme/tool-0');
    click(button('Authorize acme/front'));
    await waitFor(() => row.textContent.includes('Authorized (2)'));
    expect(sent(app, 'POST', INSTANCE_REPOSITORY_GRANTS_PATH)).toEqual([
      { organizationId: organization.id, connectionId: connection.id, pattern: 'acme/front' },
    ]);
    typeInto(search, 'back');
    click(button('Revoke acme/back'));
    await waitFor(() => row.textContent.includes('Not authorized (9)'));
    expect(sent(app, 'DELETE', instanceRepositoryGrantPath(grant.id))).toHaveLength(1);
  });

  it('shows loading, retry and an empty repository inventory', async () => {
    const organization = { id: fixtureId(7, 1), name: 'Acme', slug: 'acme', role: 'owner' };
    const connection = sourceControlConnections.find(({ id }) => id === GITHUB_APP_ID)!;
    let release!: () => void;
    const loading = new Promise<void>((resolve) => {
      release = resolve;
    });
    let unavailable = true;
    await openPage({
      mock: { sourceControlConnections: [connection] },
      respond: async (request) => {
        if (request.pathname === '/api/auth/me')
          return json(200, { ...account, currentOrganization: organization });
        if (request.pathname === organizationRepositoryGrantsPath(organization.id))
          return json(200, []);
        if (request.pathname !== sourceControlRepositoriesPath(connection.id)) return undefined;
        await loading;
        if (unavailable) return sourceControlError('host_unavailable', 'Provider unavailable');
        return json(200, { repositories: [], truncated: false });
      },
    });
    await waitFor(() => hasText('Loading repositories…'));
    release();
    await waitFor(() => named('button', 'Retry repository list') !== null);
    unavailable = false;
    click(button('Retry repository list'));
    await waitFor(() => hasText('This connection has no repositories to authorize.'));
  });

  it('shows each connection’s status with its reason, what it reaches and offers, and why not more', async () => {
    await openPage();
    expect(hasText('5 connections')).toBe(true);

    const environmentApp = card('The environment’s GitHub App');
    expect(environmentApp.textContent).toContain('Error');
    expect(environmentApp.textContent).toContain(
      'GitHub did not answer at the last check. The next successful check clears this.',
    );
    expect(environmentApp.textContent).toContain(
      // The quotes of <q> come from CSS.
      'GitHub said: GitHub answered 503 Service Unavailable.',
    );
    expect(environmentApp.textContent).toContain('from the server’s environment');
    expect(environmentApp.textContent).toContain(
      'Webhooks unavailable: the server holds no webhook secret for this App',
    );
    expect(environmentApp.textContent).toContain('Set by the server’s ORCH_GITHUB_* variables');
    expect(named('button', 'Remove The environment’s GitHub App')).toBeNull();

    const app = card(defaultGitHubAppName('k3v9q2xa'));
    expect(app.textContent).toContain('Connected');
    expect(
      Array.from(app.querySelectorAll('ul[aria-label="Installations"] > li > span')).map(
        (span) => span.textContent,
      ),
    ).toEqual([
      'cctf-team (organization) · selected repositories',
      'you-example (user) · all repositories',
    ]);
    expect(
      Array.from(app.querySelectorAll('ul[aria-label="Capabilities"] li')).map(
        (item) => item.textContent,
      ),
    ).toEqual([
      'Clone and fetch',
      'Push',
      'Branches',
      'Pull requests',
      'Checks',
      'Reviews',
      'Webhooks',
    ]);
    const open = Array.from(app.querySelectorAll('a')).find((link) =>
      link.textContent.startsWith('Open on GitHub'),
    );
    expect(open?.getAttribute('href')).toBe('https://github.com/apps/orchestrator-k3v9q2xa');
    expect(open?.getAttribute('target')).toBe('_blank');
    expect(open?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(app.textContent).not.toContain('Install on GitHub');

    const selfManaged = card('gitlab.example.com');
    expect(selfManaged.textContent).toContain('The projects of @you (new tab) (You)');
    expect(
      Array.from(selfManaged.querySelectorAll('a'))
        .find((link) => link.textContent.startsWith('@you'))
        ?.getAttribute('href'),
    ).toBe('https://gitlab.example.com/you');
    expect(selfManaged.textContent).toContain('Scopes: api · GitLab 17.9.2-ee');
    expect(selfManaged.textContent).toContain('Merge requests');
    expect(selfManaged.textContent).toContain(
      'Push unavailable: GitLab cannot be shown to confine a push token',
    );
    expect(named('button', 'Authorize again gitlab.example.com on GitLab')).not.toBeNull();

    const pendingGitLab = card('gitlab.com');
    expect(pendingGitLab.textContent).toContain('Action required');
    expect(pendingGitLab.textContent).toContain(
      'Not authorized yet. Authorize it on GitLab to finish connecting.',
    );
    expect(pendingGitLab.textContent).toContain('Not checked yet');
    expect(pendingGitLab.textContent).toContain('Nothing yet');

    const pendingApp = card('cctf-ci');
    expect(pendingApp.textContent).toContain('ghe.example.com');
    expect(pendingApp.textContent).toContain('No installation yet');
    expect(named<HTMLAnchorElement>('a', 'Install on GitHub')?.getAttribute('href')).toBe(
      'https://ghe.example.com/github-apps/cctf-ci/installations/new',
    );
  });

  it('checks a connection now, and says why a check was refused', async () => {
    let refuse = false;
    const app = await openPage({
      respond: (request) =>
        refuse && request.method === 'POST'
          ? sourceControlError('host_unavailable', 'GitHub did not answer')
          : undefined,
    });
    const name = defaultGitHubAppName('k3v9q2xa');
    click(button(`Check ${name} now`));
    await waitFor(() => sent(app, 'POST', sourceControlCheckPath(GITHUB_APP_ID)).length === 1);
    await waitFor(() => button(`Check ${name} now`).textContent === 'Check now');
    refuse = true;
    click(button(`Check ${name} now`));
    await waitFor(() =>
      card(name).textContent.includes('The provider did not answer. Try again in a moment.'),
    );
  });

  it('removes a connection after confirmation, announces it and moves focus to the list', async () => {
    const app = await openPage();
    const trash = button('Remove gitlab.com');
    trash.focus();
    click(trash);
    const dialog = await waitFor(() => document.querySelector('[role="dialog"]'));
    expect(dialog.textContent).toContain('Remove gitlab.com?');
    expect(dialog.textContent).toContain(
      'Projects on gitlab.com stop using it at once, and the tokens it gave workers are revoked. The OAuth application stays on GitLab: delete it there.',
    );
    expect(focused()?.textContent).toBe('Cancel');
    click(button('Remove'));
    await waitFor(() => sent(app, 'DELETE', sourceControlConnectionPath(GITLAB_PENDING_ID)).length);
    await waitFor(() => document.querySelector('[role="dialog"]') === null);
    await waitFor(() => hasText('4 connections'));
    expect(() => card('gitlab.com')).toThrow();
    expect(
      Array.from(document.querySelectorAll('[role="status"]')).some(
        (status) => status.textContent === 'gitlab.com removed.',
      ),
    ).toBe(true);
    expect(focused()?.textContent).toBe('Connections');
  });

  it('does not bring back a removed connection when a check started before answers after', async () => {
    let releaseCheck = (): void => undefined;
    const checkHeld = new Promise<void>((resolve) => {
      releaseCheck = resolve;
    });
    const app = await openPage({
      respond: async (request) => {
        if (request.pathname === sourceControlCheckPath(GITHUB_PENDING_ID)) await checkHeld;
        return undefined;
      },
    });
    click(button('Check cctf-ci now'));
    await waitFor(() => sent(app, 'POST', sourceControlCheckPath(GITHUB_PENDING_ID)).length === 1);
    click(button('Remove cctf-ci'));
    await waitFor(() => document.querySelector('[role="dialog"]'));
    click(button('Remove'));
    await waitFor(() => document.querySelector('[role="dialog"]') === null);
    await waitFor(() => hasText('4 connections'));
    expect(() => card('cctf-ci')).toThrow();

    // The check succeeded on the server before the removal; its answer arrives last.
    releaseCheck();
    await settle();
    expect(() => card('cctf-ci')).toThrow();
    expect(hasText('4 connections')).toBe(true);
  });

  it('keeps a removed connection removed when an older list read answers after the removal', async () => {
    const late = lateListRead();
    const app = await openPage({
      mock: { sourceControlConnections: withoutGitLabCom },
      respond: late.respond,
    });
    late.start();
    await waitFor(() => sent(app, 'GET', SOURCE_CONTROL_CONNECTIONS_PATH).length === 2);
    click(button('Remove cctf-ci'));
    await waitFor(() => document.querySelector('[role="dialog"]'));
    click(button('Remove'));
    await waitFor(() => document.querySelector('[role="dialog"]') === null);
    await waitFor(() => hasText('3 connections'));
    expect(() => card('cctf-ci')).toThrow();

    late.release();
    await settle();
    expect(() => card('cctf-ci')).toThrow();
    expect(hasText('3 connections')).toBe(true);
    // Read again from the server once the removal is done.
    expect(sent(app, 'GET', SOURCE_CONTROL_CONNECTIONS_PATH)).toHaveLength(3);
  });

  it('keeps the confirmation open with the reason when a removal is refused', async () => {
    await openPage({
      respond: (request) =>
        request.method === 'DELETE'
          ? sourceControlError('not_found', 'No such connection')
          : undefined,
    });
    click(button('Remove cctf-ci'));
    await waitFor(() => document.querySelector('[role="dialog"]'));
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      'The App stays on GitHub: delete it there, from its page.',
    );
    click(button('Remove'));
    await waitFor(() =>
      document
        .querySelector('[role="dialog"]')
        ?.textContent.includes('This connection no longer exists. Reload the page.'),
    );
    expect(card('cctf-ci')).toBeDefined();
  });

  it('authorizes a GitLab connection from its row, only on its own GitLab', async () => {
    const assign = vi.spyOn(browserNavigation, 'assign').mockImplementation(() => undefined);
    let elsewhere = false;
    const app = await openPage({
      respond: (request) =>
        elsewhere && request.pathname === gitLabAuthorizePath(GITLAB_PENDING_ID)
          ? json(200, {
              authorizeUrl: 'https://gitlab.evil.example/oauth/authorize?client_id=x',
              state: SOURCE_CONTROL_STATE,
              expiresAt: '2026-12-10T22:10:00.000Z',
            })
          : undefined,
    });
    elsewhere = true;
    click(button('Authorize gitlab.com on GitLab'));
    await waitFor(() =>
      card('gitlab.com').textContent.includes(
        'The server answered an address that is not on https://gitlab.com: the browser stays here.',
      ),
    );
    expect(assign).not.toHaveBeenCalled();

    elsewhere = false;
    click(button('Authorize gitlab.com on GitLab'));
    await waitFor(() => assign.mock.calls.length === 1);
    const url = new URL(String(assign.mock.calls[0]?.[0]));
    expect(url.origin + url.pathname).toBe('https://gitlab.com/oauth/authorize');
    expect(url.searchParams.get('client_id')).toMatch(/^b4c1/);
    expect(url.searchParams.get('redirect_uri')).toBe(
      `${SOURCE_CONTROL_ORIGIN}/api/source-control/gitlab/callback`,
    );
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(sent(app, 'POST', gitLabAuthorizePath(GITLAB_PENDING_ID))).toHaveLength(2);
    expect(button('Authorize gitlab.com on GitLab').textContent).toBe('Opening GitLab…');
    expect(button('Authorize gitlab.com on GitLab').disabled).toBe(true);
  });
  it('disables Check now and Authorize while an authorization is pending, and resets neither', async () => {
    const assign = vi.spyOn(browserNavigation, 'assign').mockImplementation(() => undefined);
    let releaseAuthorize = (): void => undefined;
    const authorizeHeld = new Promise<void>((resolve) => {
      releaseAuthorize = resolve;
    });
    const app = await openPage({
      respond: async (request) => {
        if (request.pathname === gitLabAuthorizePath(GITLAB_PENDING_ID)) await authorizeHeld;
        return undefined;
      },
    });
    click(button('Authorize gitlab.com on GitLab'));
    await waitFor(() => sent(app, 'POST', gitLabAuthorizePath(GITLAB_PENDING_ID)).length === 1);
    expect(button('Check gitlab.com now').disabled).toBe(true);
    expect(button('Authorize gitlab.com on GitLab').disabled).toBe(true);
    expect(button('Remove gitlab.com').disabled).toBe(true);
    click(button('Check gitlab.com now'));
    click(button('Authorize gitlab.com on GitLab'));
    click(button('Remove gitlab.com'));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    // Another row's actions stay available.
    expect(button('Check cctf-ci now').disabled).toBe(false);
    releaseAuthorize();
    await waitFor(() => assign.mock.calls.length === 1);
    await settle();
    expect(sent(app, 'POST', gitLabAuthorizePath(GITLAB_PENDING_ID))).toHaveLength(1);
    expect(sent(app, 'POST', sourceControlCheckPath(GITLAB_PENDING_ID))).toHaveLength(0);
    expect(assign).toHaveBeenCalledTimes(1);
    // The browser is leaving: the row stays disabled, and nothing was removed.
    expect(button('Check gitlab.com now').disabled).toBe(true);
    expect(button('Remove gitlab.com').disabled).toBe(true);
    expect(app.requests.some((request) => request.method === 'DELETE')).toBe(false);
  });

  it('lets a failed authorization be retried, and a check clears its error', async () => {
    let refuse = true;
    await openPage({
      respond: (request) =>
        refuse && request.pathname === gitLabAuthorizePath(GITLAB_PENDING_ID)
          ? sourceControlError('limit_reached', '10 flows started and not finished')
          : undefined,
    });
    click(button('Authorize gitlab.com on GitLab'));
    await waitFor(() => card('gitlab.com').textContent.includes('Limit reached: 10 flows started'));
    expect(button('Check gitlab.com now').disabled).toBe(false);
    expect(button('Remove gitlab.com').disabled).toBe(false);
    refuse = false;
    click(button('Check gitlab.com now'));
    await waitFor(() => !card('gitlab.com').textContent.includes('Limit reached'));
    expect(button('Authorize gitlab.com on GitLab').disabled).toBe(false);
  });
});

describe('connecting GitHub', () => {
  it('starts an App for an organization, then sends the browser to the server’s manifest form', async () => {
    const assign = vi.spyOn(browserNavigation, 'assign').mockImplementation(() => undefined);
    const submit = vi.spyOn(HTMLFormElement.prototype, 'submit');
    const app = await openPage();
    const opener = button('Connect GitHub');
    opener.focus();
    click(opener);
    const form = document.querySelector('form[aria-label="Connect GitHub"]');
    expect(form).not.toBeNull();
    expect((focused() as HTMLInputElement | null)?.value).toBe('personal');
    expect(button('Connect GitHub').disabled).toBe(true);

    click(document.querySelector<HTMLInputElement>('input[value="organization"]')!);
    click(button('Continue to GitHub'));
    expect(hasText('Enter the organization’s login.')).toBe(true);
    expect(input('Organization login').getAttribute('aria-invalid')).toBe('true');
    expect(sent(app, 'POST', GITHUB_APP_MANIFEST_PATH)).toHaveLength(0);

    typeInto(input('Organization login'), 'cctf-team');
    click(button('Continue to GitHub'));
    await waitFor(() => assign.mock.calls.length === 1);
    expect(sent(app, 'POST', GITHUB_APP_MANIFEST_PATH)).toEqual([
      { baseUrl: 'https://github.com', organization: 'cctf-team', appName: null },
    ]);
    // The server's page posts the manifest under its own policy: the app posts nothing.
    expect(assign).toHaveBeenCalledWith(
      `/api/source-control/github/manifest/form?state=${SOURCE_CONTROL_STATE}`,
    );
    expect(gitHubManifestFormUrl(SOURCE_CONTROL_STATE)).toBe(assign.mock.calls[0]?.[0]);
    expect(submit).not.toHaveBeenCalled();
    expect(document.querySelector('form[method="post"]')).toBeNull();
    expect(button('Opening GitHub…').disabled).toBe(true);
  });

  it('sends the name and the Enterprise Server the admin chose', async () => {
    const assign = vi.spyOn(browserNavigation, 'assign').mockImplementation(() => undefined);
    const app = await openPage();
    click(button('Connect GitHub'));
    typeInto(input('GitHub address'), 'https://GHE.example.com/');
    typeInto(input('App name (optional)'), ' cctf-ci ');
    click(button('Continue to GitHub'));
    await waitFor(() => assign.mock.calls.length === 1);
    expect(sent(app, 'POST', GITHUB_APP_MANIFEST_PATH)).toEqual([
      { baseUrl: 'https://ghe.example.com', organization: null, appName: 'cctf-ci' },
    ]);
    expect(assign).toHaveBeenCalledWith(gitHubManifestFormUrl(SOURCE_CONTROL_STATE));
  });

  it('gets ready again when the page comes back from the back-forward cache', async () => {
    const assign = vi.spyOn(browserNavigation, 'assign').mockImplementation(() => undefined);
    await openPage();
    click(button('Connect GitHub'));
    click(button('Continue to GitHub'));
    await waitFor(() => assign.mock.calls.length === 1);
    expect(button('Opening GitHub…').disabled).toBe(true);
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    await waitFor(() => named('button', 'Continue to GitHub'));
    expect(button('Continue to GitHub').disabled).toBe(false);
  });

  it('leaves for no flow whose GitHub is not the chosen one, and shows the server’s refusal', async () => {
    const assign = vi.spyOn(browserNavigation, 'assign').mockImplementation(() => undefined);
    let answer: 'elsewhere' | 'no key' = 'elsewhere';
    await openPage({
      respond: (request: MockRequest) => {
        if (request.pathname !== GITHUB_APP_MANIFEST_PATH) return undefined;
        if (answer === 'no key') {
          return sourceControlError('encryption_key_missing', 'No ORCH_ENVIRONMENT_KEY');
        }
        return json(201, {
          connectionId: NEW_SOURCE_CONTROL_ID,
          postUrl: `https://github.com.evil.example/settings/apps/new?state=${SOURCE_CONTROL_STATE}`,
          manifest: buildGitHubAppManifest({
            name: 'cctf-ci',
            publicOrigin: SOURCE_CONTROL_ORIGIN,
            connectionId: NEW_SOURCE_CONTROL_ID,
          }),
          state: SOURCE_CONTROL_STATE,
          expiresAt: '2026-12-10T23:00:00.000Z',
        });
      },
    });
    click(button('Connect GitHub'));
    click(button('Continue to GitHub'));
    await waitFor(() =>
      hasText(
        'The server answered an address that is not on https://github.com: nothing was sent.',
      ),
    );
    expect(assign).not.toHaveBeenCalled();
    expect(button('Continue to GitHub').disabled).toBe(false);
    answer = 'no key';
    click(button('Continue to GitHub'));
    await waitFor(() =>
      hasText(
        'The server has no encryption key (ORCH_ENVIRONMENT_KEY), so it cannot store a connection.',
      ),
    );
    expect(assign).not.toHaveBeenCalled();
  });

  it('tells when the server will not get GitHub’s events (plain http)', async () => {
    await openPage({ mock: { sourceControlWebhooks: false } });
    click(button('Connect GitHub'));
    expect(hasText('This server is not reached over https')).toBe(true);
  });

  it('closes with Escape or Cancel and gives focus back to its button', async () => {
    await openPage();
    const opener = button('Connect GitHub');
    opener.focus();
    click(opener);
    const form = document.querySelector('form[aria-label="Connect GitHub"]');
    if (form === null) throw new Error('No form');
    press(form, 'Escape');
    await waitFor(() => document.querySelector('form[aria-label="Connect GitHub"]') === null);
    expect(focused()).toBe(button('Connect GitHub'));
    click(button('Connect GitHub'));
    click(button('Cancel'));
    await settle();
    expect(document.querySelector('form[aria-label="Connect GitHub"]')).toBeNull();
    expect(focused()).toBe(button('Connect GitHub'));
  });
});

describe('connecting GitLab', () => {
  it('registers an application, forgets its secret, then sends the browser to authorize it', async () => {
    const assign = vi.spyOn(browserNavigation, 'assign').mockImplementation(() => undefined);
    const app = await openPage({ mock: { sourceControlConnections: withoutGitLabCom } });
    click(button('Connect GitLab'));
    expect(focused()).toBe(input('GitLab address'));
    const values = Array.from(document.querySelectorAll('form code')).map(
      (code) => code.textContent,
    );
    expect(values).toEqual([`${SOURCE_CONTROL_ORIGIN}/api/source-control/gitlab/callback`, 'api']);
    expect(named('button', 'Copy Redirect URI')).not.toBeNull();
    expect(document.querySelector('form [role="switch"]')).toBeNull();
    const applications = Array.from(document.querySelectorAll('form a')).find((link) =>
      link.textContent.startsWith('Open Applications on gitlab.com'),
    );
    expect(applications?.getAttribute('href')).toBe(
      'https://gitlab.com/-/user_settings/applications',
    );

    typeInto(input('Application ID'), 'b4c1d2e3');
    typeInto(input('Secret'), SECRET);
    expect(input('Secret').type).toBe('password');
    click(button('Register and authorize'));
    await waitFor(() => assign.mock.calls.length === 1);

    expect(sent(app, 'POST', GITLAB_APPLICATIONS_PATH)).toEqual([
      {
        baseUrl: 'https://gitlab.com',
        applicationId: 'b4c1d2e3',
        secret: SECRET,
        displayName: null,
        pushThroughExternalBots: false,
      },
    ]);
    expect(sent(app, 'POST', gitLabAuthorizePath(NEW_SOURCE_CONTROL_ID))).toHaveLength(1);
    const url = new URL(String(assign.mock.calls[0]?.[0]));
    expect(url.origin).toBe('https://gitlab.com');
    expect(url.searchParams.get('client_id')).toBe('b4c1d2e3');
    expect(url.searchParams.get('scope')).toBe('api');
    expect(input('Secret').value).toBe('');
    expect(button('Opening GitLab…').disabled).toBe(true);
    // The new connection is listed; the secret is nowhere on the page, in storage or the URL.
    await waitFor(() => card('gitlab.com').textContent.includes('Action required'));
    expect(document.body.innerHTML).not.toContain(SECRET);
    expect(storageText(localStorage)).not.toContain(SECRET);
    expect(storageText(sessionStorage)).not.toContain(SECRET);
    expect(app.router.state.location.href).not.toContain(SECRET);
  });

  it('offers push through External bots on a self-managed GitLab, with its scopes', async () => {
    const assign = vi.spyOn(browserNavigation, 'assign').mockImplementation(() => undefined);
    const app = await openPage();
    click(button('Connect GitLab'));
    typeInto(input('GitLab address'), 'https://gitlab.internal.example.com');
    const toggle = document.querySelector<HTMLButtonElement>('form [role="switch"]');
    if (toggle === null) throw new Error('No switch');
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    click(toggle);
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(
      Array.from(document.querySelectorAll('form code')).map((code) => code.textContent),
    ).toEqual([`${SOURCE_CONTROL_ORIGIN}/api/source-control/gitlab/callback`, 'api admin_mode']);
    expect(hasText('Authorize as an administrator.')).toBe(true);
    typeInto(input('Application ID'), 'abc123');
    typeInto(input('Secret'), SECRET);
    typeInto(input('Display name (optional)'), 'Internal GitLab');
    click(button('Register and authorize'));
    await waitFor(() => assign.mock.calls.length === 1);
    expect(sent(app, 'POST', GITLAB_APPLICATIONS_PATH)).toEqual([
      {
        baseUrl: 'https://gitlab.internal.example.com',
        applicationId: 'abc123',
        secret: SECRET,
        displayName: 'Internal GitLab',
        pushThroughExternalBots: true,
      },
    ]);
    const url = new URL(String(assign.mock.calls[0]?.[0]));
    expect(url.origin).toBe('https://gitlab.internal.example.com');
    expect(url.searchParams.get('scope')).toBe('api admin_mode');
  });

  it('checks the form before sending anything, and keeps no secret after a refusal', async () => {
    const app = await openPage();
    click(button('Connect GitLab'));
    click(button('Register and authorize'));
    expect(hasText('Enter the application ID GitLab shows.')).toBe(true);
    expect(hasText('Enter the secret GitLab shows.')).toBe(true);
    typeInto(input('Application ID'), 'b4c1d2e3');
    typeInto(input('Secret'), 'short');
    click(button('Register and authorize'));
    expect(hasText('At least 8 characters.')).toBe(true);
    expect(sent(app, 'POST', GITLAB_APPLICATIONS_PATH)).toHaveLength(0);

    // gitlab.com is connected in the samples: the server refuses a second one.
    typeInto(input('Secret'), SECRET);
    click(button('Register and authorize'));
    await waitFor(() =>
      hasText(
        'Already connected: A connection already serves https://gitlab.com Enter the secret again to retry.',
      ),
    );
    expect(input('Secret').value).toBe('');
    expect(input('Application ID').value).toBe('b4c1d2e3');
    expect(button('Register and authorize').disabled).toBe(false);
  });

  it('keeps the new row from authorizing while the form is authorizing it', async () => {
    const assign = vi.spyOn(browserNavigation, 'assign').mockImplementation(() => undefined);
    let releaseAuthorize = (): void => undefined;
    const authorizeHeld = new Promise<void>((resolve) => {
      releaseAuthorize = resolve;
    });
    const app = await openPage({
      mock: { sourceControlConnections: withoutGitLabCom },
      respond: async (request) => {
        if (request.pathname === gitLabAuthorizePath(NEW_SOURCE_CONTROL_ID)) await authorizeHeld;
        return undefined;
      },
    });
    click(button('Connect GitLab'));
    typeInto(input('Application ID'), 'b4c1d2e3');
    typeInto(input('Secret'), SECRET);
    click(button('Register and authorize'));
    await waitFor(() => sent(app, 'POST', gitLabAuthorizePath(NEW_SOURCE_CONTROL_ID)).length === 1);
    const rowAuthorize = await waitFor(() => {
      const authorize = button('Authorize gitlab.com on GitLab');
      expect(authorize.disabled).toBe(true);
      expect(authorize.textContent).toBe('Opening GitLab…');
      return authorize;
    });
    expect(button('Check gitlab.com now').disabled).toBe(true);
    expect(button('Remove gitlab.com').disabled).toBe(true);
    click(rowAuthorize);
    click(button('Remove gitlab.com'));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    releaseAuthorize();
    await waitFor(() => assign.mock.calls.length === 1);
    await settle();
    expect(sent(app, 'POST', gitLabAuthorizePath(NEW_SOURCE_CONTROL_ID))).toHaveLength(1);
    expect(assign).toHaveBeenCalledTimes(1);
  });

  it('keeps a registered connection listed when an older list read answers after the registration', async () => {
    const late = lateListRead();
    const app = await openPage({
      mock: { sourceControlConnections: withoutGitLabCom },
      respond: async (request) =>
        request.pathname === gitLabAuthorizePath(NEW_SOURCE_CONTROL_ID)
          ? sourceControlError('limit_reached', '10 flows started and not finished')
          : late.respond(request),
    });
    const { queryClient } = app.router.options.context;
    const listIsIdle = () =>
      queryClient.getQueryState(sourceControlKeys.connections)?.fetchStatus === 'idle';
    await waitFor(listIsIdle);
    late.start();
    await waitFor(() => sent(app, 'GET', SOURCE_CONTROL_CONNECTIONS_PATH).length === 2);
    click(button('Connect GitLab'));
    typeInto(input('Application ID'), 'b4c1d2e3');
    typeInto(input('Secret'), SECRET);
    click(button('Register and authorize'));
    await waitFor(() => document.querySelector('form[aria-label="Connect GitLab"]') === null);
    await waitFor(() => card('gitlab.com'));

    // Let the post-registration refresh finish before the stale reply arrives.
    await waitFor(
      () => sent(app, 'GET', SOURCE_CONTROL_CONNECTIONS_PATH).length === 3 && listIsIdle(),
    );
    late.release();
    await settle();
    expect(card('gitlab.com').textContent).toContain('Action required');
    expect(hasText('5 connections')).toBe(true);
    expect(sent(app, 'GET', SOURCE_CONTROL_CONNECTIONS_PATH)).toHaveLength(3);
  });

  it('keeps a registered connection when its authorization cannot start, and says how to retry', async () => {
    const assign = vi.spyOn(browserNavigation, 'assign').mockImplementation(() => undefined);
    await openPage({
      mock: { sourceControlConnections: withoutGitLabCom },
      respond: (request) =>
        request.pathname === gitLabAuthorizePath(NEW_SOURCE_CONTROL_ID)
          ? sourceControlError('limit_reached', '10 flows started and not finished')
          : undefined,
    });
    const opener = button('Connect GitLab');
    opener.focus();
    click(opener);
    typeInto(input('Application ID'), 'b4c1d2e3');
    typeInto(input('Secret'), SECRET);
    click(button('Register and authorize'));
    await waitFor(() => document.querySelector('form[aria-label="Connect GitLab"]') === null);
    await waitFor(() => {
      expect(hasText(GITLAB_AUTHORIZATION_FAILURE)).toBe(true);
      expect(button('Authorize gitlab.com on GitLab').disabled).toBe(false);
      expect(button('Check gitlab.com now').disabled).toBe(false);
      expect(button('Remove gitlab.com').disabled).toBe(false);
      return true;
    });
    expect(assign).not.toHaveBeenCalled();
    expect(focused()).toBe(button('Connect GitLab'));
  });

  it('keeps the form open until the retry row can appear with the authorization failure', async () => {
    let releaseAuthorize = (): void => undefined;
    const authorizeHeld = new Promise<void>((resolve) => {
      releaseAuthorize = resolve;
    });
    const authorizePath = gitLabAuthorizePath(NEW_SOURCE_CONTROL_ID);
    const app = await openPage({
      mock: { sourceControlConnections: withoutGitLabCom },
      respond: async ({ pathname }) => {
        if (pathname !== authorizePath) return undefined;
        await authorizeHeld;
        return sourceControlError('limit_reached', '10 flows started and not finished');
      },
    });

    let releaseList = (): void => undefined;
    const listHeld = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    // The cache can have the new row before the page receives its notification.
    notifyManager.setScheduler((notify) => {
      void listHeld.then(notify);
    });
    try {
      click(button('Connect GitLab'));
      typeInto(input('Application ID'), 'b4c1d2e3');
      typeInto(input('Secret'), SECRET);
      click(button('Register and authorize'));
      await waitFor(() => sent(app, 'POST', authorizePath).length === 1);
      await act(() => {
        releaseAuthorize();
        return authorizeHeld;
      });

      expect(named('button', 'Authorize gitlab.com on GitLab')).toBeNull();
      expect(hasText(GITLAB_AUTHORIZATION_FAILURE)).toBe(false);
      expect(document.querySelector('form[aria-label="Connect GitLab"]')).not.toBeNull();
    } finally {
      releaseAuthorize();
      notifyManager.setScheduler(defaultScheduler);
      await act(() => {
        releaseList();
        return listHeld;
      });
    }

    await waitFor(() => hasText(GITLAB_AUTHORIZATION_FAILURE));
    expect(button('Authorize gitlab.com on GitLab').disabled).toBe(false);
    expect(document.querySelector('form[aria-label="Connect GitLab"]')).toBeNull();
  });
});

describe('an expired login', () => {
  it.each([
    ['registering a GitLab application', GITLAB_APPLICATIONS_PATH, 'gitlab'],
    ['starting a GitLab authorization', gitLabAuthorizePath(NEW_SOURCE_CONTROL_ID), 'gitlab'],
    ['starting a GitHub App', GITHUB_APP_MANIFEST_PATH, 'github'],
  ] as const)(
    'opens the login page, back to this page after, when %s answers 401',
    async (_case, path, form) => {
      const assign = vi.spyOn(browserNavigation, 'assign').mockImplementation(() => undefined);
      const app = await openPage({
        mock: { sourceControlConnections: withoutGitLabCom },
        respond: (request) =>
          request.pathname === path
            ? json(401, { statusCode: 401, error: 'Unauthorized', message: 'Not logged in' })
            : undefined,
      });
      if (form === 'gitlab') {
        click(button('Connect GitLab'));
        typeInto(input('Application ID'), 'b4c1d2e3');
        typeInto(input('Secret'), SECRET);
        click(button('Register and authorize'));
      } else {
        click(button('Connect GitHub'));
        click(button('Continue to GitHub'));
      }
      await waitFor(() => app.router.state.location.pathname === '/login');
      expect(app.router.state.location.search).toEqual({ redirect: PAGE });
      expect(assign).not.toHaveBeenCalled();
      expect(document.body.innerHTML).not.toContain(SECRET);
    },
  );
});

describe('back from a provider', () => {
  it('says what the installation did, focused, names the connection and highlights its row', async () => {
    const app = await openPage({
      route: sourceControlSettingsUrl({ connection: GITHUB_APP_ID, outcome: 'installed' }),
    });
    await waitFor(() => hasText('is installed and connected'));
    const message = document.getElementById('source-control-flow-message');
    expect(message?.getAttribute('role')).toBe('status');
    expect(message?.textContent).toContain(
      'Orchestrator-k3v9q2xa is installed and connected. Workers can use its repositories.',
    );
    expect(focused()).toBe(message);
    expect(card('Orchestrator-k3v9q2xa').className).toContain('border-line-strong');
    expect(card('cctf-ci').className).not.toContain('border-line-strong');

    click(button('Dismiss message'));
    await waitFor(() => app.router.state.location.searchStr === '');
    expect(document.getElementById('source-control-flow-message')).toBeNull();
  });

  it('warns when the installed App is not connected yet', async () => {
    await openPage({
      route: sourceControlSettingsUrl({ connection: GITHUB_PENDING_ID, outcome: 'installed' }),
    });
    await waitFor(() => hasText('cctf-ci was installed, and is not connected yet'));
  });

  it.each([
    [{ outcome: 'install_requested' as const }, 'an owner of the organization must approve it'],
    [{ outcome: 'authorized' as const }, 'GitLab authorized. Workers can use its projects.'],
  ])('says what %o achieved', async (query, text) => {
    await openPage({ route: sourceControlSettingsUrl(query) });
    expect(document.getElementById('source-control-flow-message')?.textContent).toContain(text);
  });

  it.each(SOURCE_CONTROL_CALLBACK_ERROR_CODES)(
    'explains a failed return (%s) as an alert',
    async (code) => {
      await openPage({ route: sourceControlSettingsUrl({ error: code }) });
      const message = document.getElementById('source-control-flow-message');
      expect(message?.getAttribute('role')).toBe('alert');
      expect(message?.textContent).toBe(callbackErrorText(code));
      expect(focused()).toBe(message);
    },
  );

  it('explains an expired flow in words', async () => {
    await openPage({ route: sourceControlSettingsUrl({ error: 'state_expired' }) });
    expect(document.getElementById('source-control-flow-message')?.textContent).toBe(
      'The connection took too long and expired. Start it again.',
    );
  });

  it('ignores a query it does not know', async () => {
    await openPage({ route: `${PAGE}?error=bogus&outcome=nope&connection=not-a-uuid` });
    expect(document.getElementById('source-control-flow-message')).toBeNull();
    expect(
      validateSourceControlSearch({ error: 'bogus', outcome: 'nope', connection: 'x' }),
    ).toEqual({});
    expect(
      validateSourceControlSearch({ connection: GITHUB_APP_ID, outcome: 'installed', extra: 1 }),
    ).toEqual({ connection: GITHUB_APP_ID, outcome: 'installed' });
    expect(validateSourceControlSearch({ error: 42 })).toEqual({});
  });
});
