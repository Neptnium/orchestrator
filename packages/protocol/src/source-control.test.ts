import { describe, expect, it } from 'vitest';
import {
  APP_DISPLAY_NAME,
  APP_SLUG,
  buildGitHubAppManifest,
  defaultGitHubAppName,
  ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
  GITLAB_EXTERNAL_BOT_OAUTH_SCOPES,
  GITLAB_PUSH_CONFINEMENTS,
  gitLabPushConfinement,
  grantableRepositoryAccess,
  isPushRefusalActive,
  pushCredentialFailureScope,
  REPOSITORY_PUSH_REFUSAL_KINDS,
  REPOSITORY_PUSH_REFUSAL_RETRY_MS,
  REQUEST_PUSH_FAILURE_KINDS,
  sandboxTokenRevocationState,
  GIT_HOST_LABELS,
  GIT_HOSTS,
  GITHUB_APP_CALLBACK_PATH,
  GITHUB_APP_EVENTS,
  GITHUB_APP_MANIFEST_PATH,
  GITHUB_APP_PERMISSIONS,
  GITHUB_COM_API_URL,
  GITHUB_COM_BASE_URL,
  GITHUB_ENVIRONMENT_WEBHOOK_PATH,
  GITHUB_MANIFEST_STATE_TTL_MS,
  GitHubAppCallbackQuerySchema,
  gitHubAppInstallUrl,
  GitHubAppManifestSchema,
  gitHubAppManifestPostUrl,
  gitHubAppSetupPath,
  GitHubAppSetupQuerySchema,
  gitHubApiUrl,
  gitHubAppWebhookPath,
  GitHubManifestStartSchema,
  GITLAB_APPLICATIONS_PATH,
  GITLAB_COM_BASE_URL,
  GITLAB_OAUTH_CALLBACK_PATH,
  GITLAB_OAUTH_SCOPES,
  gitLabApiUrl,
  gitLabApplicationsUrl,
  GitLabAuthorizationStartSchema,
  gitLabAuthorizePath,
  gitLabAuthorizeUrl,
  GitLabCallbackQuerySchema,
  hasSourceControlCapability,
  IdSchema,
  isKnownSourceControlProvider,
  MAX_GITHUB_APP_NAME_LENGTH,
  MeSchema,
  normalizeSourceControlBaseUrl,
  ProjectSchema,
  RegisterGitLabRequestSchema,
  repositoryHostOf,
  rankSourceControlConnections,
  selectSourceControlConnection,
  SOURCE_CONTROL_API_PATH,
  SOURCE_CONTROL_CALLBACK_ERROR_CODES,
  SOURCE_CONTROL_CAPABILITIES,
  SOURCE_CONTROL_CONNECTIONS_PATH,
  SOURCE_CONTROL_ERROR_CODES,
  SOURCE_CONTROL_ERROR_HTTP_STATUS,
  SOURCE_CONTROL_LIMITATION_REASONS,
  SOURCE_CONTROL_OPTIONS_PATH,
  SOURCE_CONTROL_PROVIDER_PROFILES,
  SOURCE_CONTROL_PROVIDERS,
  SOURCE_CONTROL_SETTINGS_PAGE_PATH,
  SOURCE_CONTROL_STATUS_REASONS,
  SourceControlApiErrorSchema,
  SourceControlBaseUrlSchema,
  type SourceControlAccountReach,
  type SourceControlCandidate,
  sourceControlCheckPath,
  type SourceControlConnection,
  sourceControlConnectionPath,
  sourceControlCoverage,
  SourceControlConnectionListSchema,
  SourceControlConnectionSchema,
  SourceControlOptionsSchema,
  SourceControlRedirectQuerySchema,
  sourceControlRepositoryOf,
  sourceControlSettingsUrl,
  SourceControlStateSchema,
  StartGitHubAppRequestSchema,
  VERSION_CONTROL_SYSTEMS,
} from './index.js';

const ID = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f';
const OTHER_ID = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e71';
const TS = '2026-12-12T21:00:00.000Z';
const STATE = 'Q2hhbmdlIG1lOiAzMiByYW5kb20gYnl0ZXMgaGVyZSE';

const github: SourceControlConnection = {
  id: ID,
  provider: 'github',
  vcs: 'git',
  capabilities: [...SOURCE_CONTROL_CAPABILITIES],
  limitations: [],
  source: 'settings',
  displayName: 'Orchestrator-k3v9q2xa',
  baseUrl: 'https://github.com',
  repositoryHost: 'github.com',
  apiUrl: 'https://api.github.com',
  status: 'connected',
  statusReason: null,
  statusMessage: null,
  details: {
    provider: 'github',
    appId: '123456',
    slug: 'orchestrator-k3v9q2xa',
    name: 'Orchestrator-k3v9q2xa',
    owner: 'octocat',
    htmlUrl: 'https://github.com/apps/orchestrator-k3v9q2xa',
    installUrl: 'https://github.com/apps/orchestrator-k3v9q2xa/installations/new',
    installations: [
      {
        id: '4242',
        account: { login: 'example', type: 'organization' },
        repositorySelection: 'selected',
        suspended: false,
        manageUrl: 'https://github.com/organizations/example/settings/installations/4242',
      },
    ],
  },
  createdAt: TS,
  updatedAt: TS,
  checkedAt: TS,
};

const gitlab: SourceControlConnection = {
  id: OTHER_ID,
  provider: 'gitlab',
  vcs: 'git',
  // A self-managed GitLab without push through External bots: fetch only.
  capabilities: SOURCE_CONTROL_PROVIDER_PROFILES.gitlab.capabilities.filter(
    (capability) => capability !== 'repository_push',
  ),
  limitations: [{ capability: 'repository_push', reason: 'push_not_confined', message: null }],
  source: 'settings',
  displayName: 'gitlab.example.com',
  baseUrl: 'https://gitlab.example.com',
  repositoryHost: 'gitlab.example.com',
  apiUrl: 'https://gitlab.example.com/api/v4',
  status: 'connected',
  statusReason: null,
  statusMessage: null,
  details: {
    provider: 'gitlab',
    applicationId: 'a'.repeat(64),
    scopes: ['api'],
    user: {
      id: '17',
      username: 'maintainer',
      name: 'A Maintainer',
      webUrl: 'https://gitlab.example.com/maintainer',
    },
    authorizedAt: TS,
    version: '18.4.1-ee',
    pushThroughExternalBots: false,
    pushConfinement: null,
  },
  createdAt: TS,
  updatedAt: TS,
  checkedAt: TS,
};

describe('source control providers', () => {
  it('know GitHub and GitLab, both git, and keep GIT_HOSTS the same list', () => {
    expect(SOURCE_CONTROL_PROVIDERS).toEqual(['github', 'gitlab']);
    expect(VERSION_CONTROL_SYSTEMS).toEqual(['git']);
    expect(GIT_HOSTS).toEqual(SOURCE_CONTROL_PROVIDERS);
    expect(GIT_HOST_LABELS).toEqual({ github: 'GitHub', gitlab: 'GitLab' });
    for (const provider of SOURCE_CONTROL_PROVIDERS) {
      expect(SOURCE_CONTROL_PROVIDER_PROFILES[provider].vcs).toBe('git');
      expect(isKnownSourceControlProvider(provider)).toBe(true);
    }
    expect(isKnownSourceControlProvider('bitbucket')).toBe(false);
  });

  it('declare what each provider can do: GitLab push only when confined, no webhooks', () => {
    expect([...SOURCE_CONTROL_PROVIDER_PROFILES.github.capabilities]).toEqual([
      'repository_fetch',
      'repository_push',
      'branches',
      'change_requests',
      'checks',
      'reviews',
      'webhooks',
    ]);
    expect(SOURCE_CONTROL_PROVIDER_PROFILES.gitlab.capabilities).not.toContain('webhooks');
    expect(SOURCE_CONTROL_PROVIDER_PROFILES.gitlab.capabilities).toContain('repository_fetch');
    // Possible for a GitLab connection, declared only under a verified confinement.
    expect(SOURCE_CONTROL_PROVIDER_PROFILES.gitlab.capabilities).toContain('repository_push');
    expect(gitlab.capabilities).not.toContain('repository_push');
    expect(gitlab.limitations).toEqual([
      { capability: 'repository_push', reason: 'push_not_confined', message: null },
    ]);
    expect(SOURCE_CONTROL_LIMITATION_REASONS).toEqual([
      'push_not_confined',
      'admin_required',
      'webhook_secret_missing',
      'push_refused',
    ]);
    expect(SOURCE_CONTROL_PROVIDER_PROFILES.github.connectMethod).toBe('app_manifest');
    expect(SOURCE_CONTROL_PROVIDER_PROFILES.gitlab.connectMethod).toBe('oauth_application');
    expect(SOURCE_CONTROL_PROVIDER_PROFILES.gitlab.defaultBaseUrl).toBe(GITLAB_COM_BASE_URL);
  });

  it('let a client ask a connection for a capability', () => {
    expect(hasSourceControlCapability(github, 'webhooks')).toBe(true);
    expect(hasSourceControlCapability(gitlab, 'webhooks')).toBe(false);
    expect(hasSourceControlCapability({ capabilities: ['something_new'] }, 'checks')).toBe(false);
  });

  it('confine GitLab push on gitlab.com, or through External bots with an admin opt-in', () => {
    const base = { pushThroughExternalBots: false, isAdmin: false, scopes: ['api'] };
    expect(gitLabPushConfinement({ ...base, baseUrl: GITLAB_COM_BASE_URL })).toEqual({
      confinement: 'no_internal_visibility',
      reason: null,
    });
    const selfManaged = { ...base, baseUrl: 'https://gitlab.example.com' };
    expect(gitLabPushConfinement(selfManaged)).toEqual({
      confinement: null,
      reason: 'push_not_confined',
    });
    const optedIn = { ...selfManaged, pushThroughExternalBots: true };
    expect(gitLabPushConfinement(optedIn)).toEqual({ confinement: null, reason: 'admin_required' });
    expect(gitLabPushConfinement({ ...optedIn, isAdmin: true })).toEqual({
      confinement: null,
      reason: 'admin_required',
    });
    expect(
      gitLabPushConfinement({ ...optedIn, isAdmin: null, scopes: ['api', 'admin_mode'] }),
    ).toEqual({ confinement: null, reason: 'admin_required' });
    expect(
      gitLabPushConfinement({
        ...optedIn,
        isAdmin: true,
        scopes: [...GITLAB_EXTERNAL_BOT_OAUTH_SCOPES],
      }),
    ).toEqual({ confinement: 'external_bot', reason: null });
    // Every confinement has a value the connection's details accept.
    for (const confinement of GITLAB_PUSH_CONFINEMENTS) {
      const details = {
        ...gitlab.details,
        pushThroughExternalBots: true,
        pushConfinement: confinement,
      };
      expect(SourceControlConnectionSchema.safeParse({ ...gitlab, details }).success).toBe(true);
    }
  });

  it('never grant a write credential without repository_push', () => {
    expect(grantableRepositoryAccess('write', github)).toBe('write');
    expect(grantableRepositoryAccess('read', github)).toBe('read');
    // A GitLab worker asks push for every git operation: it fetches, never pushes.
    expect(grantableRepositoryAccess('write', gitlab)).toBe('read');
    expect(grantableRepositoryAccess('read', gitlab)).toBe('read');
    expect(grantableRepositoryAccess('write', { capabilities: ['repository_push'] })).toBe('write');
    expect(grantableRepositoryAccess('read', { capabilities: ['repository_push'] })).toBeNull();
    expect(grantableRepositoryAccess('write', { capabilities: ['change_requests'] })).toBeNull();
  });

  it('keep read access for a repository whose push credentials the provider refused', () => {
    // gitlab.com declares push, but a Free namespace has no project access tokens.
    const gitlabCom = { capabilities: [...SOURCE_CONTROL_PROVIDER_PROFILES.gitlab.capabilities] };
    expect(grantableRepositoryAccess('write', gitlabCom)).toBe('write');
    expect(grantableRepositoryAccess('write', gitlabCom, { pushRefused: true })).toBe('read');
    expect(grantableRepositoryAccess('read', gitlabCom, { pushRefused: true })).toBe('read');
    expect(grantableRepositoryAccess('write', github, { pushRefused: false })).toBe('write');
    // A refusal that concerns the repository is recorded for it.
    expect(pushCredentialFailureScope('forbidden')).toBe('repository');
    expect(pushCredentialFailureScope('not_found')).toBe('repository');
    // A trial's one token already held elsewhere (GitLab's 400): this request only.
    expect(pushCredentialFailureScope('validation')).toBe('request');
    // An outage, or a rejected connection token, is answered as it is.
    for (const kind of ['unauthorized', 'rate_limited', 'server', 'transport', 'timeout', 'new']) {
      expect(pushCredentialFailureScope(kind)).toBeNull();
    }
    expect(REPOSITORY_PUSH_REFUSAL_KINDS).toEqual(['forbidden', 'not_found']);
    expect(REQUEST_PUSH_FAILURE_KINDS).toEqual(['validation']);
  });

  it('settle a token revocation only when the token is known to be unusable', () => {
    const now = Date.parse(TS);
    const later = '2026-12-14T00:00:00.000Z';
    const state = (
      deleteStatus: number | null,
      lookup: Parameters<typeof sandboxTokenRevocationState>[0]['lookup'],
    ) => sandboxTokenRevocationState({ deleteStatus, lookup, providerExpiresAt: later, now });
    expect(state(204, null)).toBe('settled');
    expect(state(404, 'absent')).toBe('settled');
    expect(state(404, 'inactive')).toBe('settled');
    // "404 Project Not Found": the user lost the project, the token may live on.
    expect(state(404, 'unknown')).toBe('pending');
    expect(state(404, null)).toBe('pending');
    expect(state(404, 'active')).toBe('pending');
    expect(state(500, null)).toBe('pending');
    expect(state(null, null)).toBe('pending');
    // Past the provider's own expiry, the token is unusable whatever was answered.
    expect(
      sandboxTokenRevocationState({
        deleteStatus: 404,
        lookup: 'unknown',
        providerExpiresAt: TS,
        now,
      }),
    ).toBe('settled');
  });

  it('retry push for a repository an hour after the provider refused it', () => {
    const at = Date.parse(TS);
    expect(isPushRefusalActive(null, at)).toBe(false);
    expect(isPushRefusalActive(TS, at)).toBe(true);
    expect(isPushRefusalActive(TS, at + REPOSITORY_PUSH_REFUSAL_RETRY_MS - 1)).toBe(true);
    expect(isPushRefusalActive(TS, at + REPOSITORY_PUSH_REFUSAL_RETRY_MS)).toBe(false);
    expect(isPushRefusalActive('not a date', at)).toBe(false);
  });
});

describe('source control base URLs', () => {
  it('normalise to an origin: lowercase host, no default port, no trailing slash', () => {
    expect(normalizeSourceControlBaseUrl('https://GitLab.Example.com/')).toBe(
      'https://gitlab.example.com',
    );
    expect(normalizeSourceControlBaseUrl(' https://ghe.example.com:443 ')).toBe(
      'https://ghe.example.com',
    );
    expect(normalizeSourceControlBaseUrl('https://ghe.example.com:8443')).toBe(
      'https://ghe.example.com:8443',
    );
    expect(SourceControlBaseUrlSchema.parse('https://GITHUB.com')).toBe(GITHUB_COM_BASE_URL);
  });

  it('accept plain http only to the machine itself', () => {
    expect(normalizeSourceControlBaseUrl('http://127.0.0.1:4010')).toBe('http://127.0.0.1:4010');
    expect(normalizeSourceControlBaseUrl('http://localhost:4010')).toBe('http://localhost:4010');
    expect(normalizeSourceControlBaseUrl('http://[::1]:4010')).toBe('http://[::1]:4010');
    expect(normalizeSourceControlBaseUrl('http://gitlab.example.com')).toBeNull();
  });

  it('refuse a path, credentials, a query, a fragment, an address and other schemes', () => {
    for (const text of [
      'https://example.com/gitlab',
      'https://user:pass@gitlab.example.com',
      'https://gitlab.example.com?x=1',
      'https://gitlab.example.com#top',
      'https://10.0.0.5',
      'ftp://gitlab.example.com',
      'gitlab.example.com',
      '',
      `https://${'a'.repeat(500)}.com`,
    ]) {
      expect(normalizeSourceControlBaseUrl(text), text).toBeNull();
      expect(SourceControlBaseUrlSchema.safeParse(text).success, text).toBe(false);
    }
  });

  it('give the host of repository URLs and the API of each provider', () => {
    expect(repositoryHostOf('https://ghe.example.com:8443')).toBe('ghe.example.com:8443');
    expect(gitHubApiUrl(GITHUB_COM_BASE_URL)).toBe(GITHUB_COM_API_URL);
    expect(gitHubApiUrl('https://ghe.example.com')).toBe('https://ghe.example.com/api/v3');
    expect(gitLabApiUrl(GITLAB_COM_BASE_URL)).toBe('https://gitlab.com/api/v4');
  });
});

describe('source control connections', () => {
  it('parse a GitHub and a GitLab connection as the API returns them', () => {
    expect(SourceControlConnectionSchema.parse(github)).toEqual(github);
    expect(SourceControlConnectionSchema.parse(gitlab)).toEqual(gitlab);
    expect(SourceControlConnectionListSchema.parse([github, gitlab])).toHaveLength(2);
  });

  it('parse a connection of a provider and VCS this client does not know, details dropped', () => {
    const later = {
      ...github,
      id: OTHER_ID,
      provider: 'heptapod',
      vcs: 'mercurial',
      capabilities: ['repository_fetch', 'change_requests', 'stacked_changes'],
      details: { provider: 'heptapod', anything: { nested: true } },
    };
    const parsed = SourceControlConnectionSchema.parse(later);
    expect(parsed.details).toEqual({ provider: 'heptapod' });
    expect(parsed.provider).toBe('heptapod');
    expect(hasSourceControlCapability(parsed, 'change_requests')).toBe(true);
    expect(SourceControlConnectionListSchema.parse([github, later])).toHaveLength(2);
  });

  it('refuse names that are not names', () => {
    for (const change of [
      { provider: 'GitHub' },
      { vcs: '' },
      { capabilities: ['Bad Name'] },
      { status: 'error', statusReason: 'Not A Code' },
    ]) {
      expect(SourceControlConnectionSchema.safeParse({ ...github, ...change }).success).toBe(false);
    }
  });

  it('give the environment App a fixed id that is a valid UUID', () => {
    expect(IdSchema.parse(ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID)).toBe(
      ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
    );
    const environment = {
      ...github,
      id: ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
      source: 'environment',
      // No webhook secret configured, a client id, a plain http API (tests).
      capabilities: github.capabilities.filter((capability) => capability !== 'webhooks'),
      apiUrl: 'http://127.0.0.1:4010',
      details: { ...github.details, appId: 'Iv1.0123456789abcdef', slug: null, htmlUrl: null },
    };
    expect(SourceControlConnectionSchema.safeParse(environment).success).toBe(true);
  });

  it('refuse any field that could carry a secret, at every level of a known provider', () => {
    const githubDetails = github.details as Extract<
      SourceControlConnection['details'],
      { provider: 'github' }
    >;
    const gitlabDetails = gitlab.details as Extract<
      SourceControlConnection['details'],
      { provider: 'gitlab' }
    >;
    const leaks: unknown[] = [
      { ...github, privateKey: '-----BEGIN RSA PRIVATE KEY-----' },
      { ...github, details: { ...githubDetails, webhookSecret: 'x'.repeat(20) } },
      { ...github, details: { ...githubDetails, clientSecret: 'x'.repeat(20) } },
      {
        ...github,
        details: {
          ...githubDetails,
          installations: [{ ...githubDetails.installations[0], token: 'ghs_x' }],
        },
      },
      { ...gitlab, details: { ...gitlabDetails, secret: 'gloas-x' } },
      { ...gitlab, details: { ...gitlabDetails, accessToken: 'x'.repeat(64) } },
      { ...gitlab, details: { ...gitlabDetails, refreshToken: 'x'.repeat(64) } },
      { ...gitlab, details: { ...gitlabDetails, user: { ...gitlabDetails.user, token: 'x' } } },
    ];
    for (const leak of leaks) {
      expect(SourceControlConnectionSchema.safeParse(leak).success).toBe(false);
    }
  });

  it('carry the details of their own provider only', () => {
    expect(SourceControlConnectionSchema.safeParse({ ...github, provider: 'gitlab' }).success).toBe(
      false,
    );
    expect(
      SourceControlConnectionSchema.safeParse({ ...github, details: gitlab.details }).success,
    ).toBe(false);
    // A known provider cannot hide behind the lenient details of unknown ones.
    expect(
      SourceControlConnectionSchema.safeParse({ ...github, details: { provider: 'github' } })
        .success,
    ).toBe(false);
  });

  it('have a reason exactly when not connected', () => {
    const failed = {
      ...gitlab,
      status: 'error',
      statusReason: 'authorization_revoked',
      statusMessage: 'invalid_grant',
    };
    expect(SourceControlConnectionSchema.safeParse(failed).success).toBe(true);
    expect(SourceControlConnectionSchema.safeParse({ ...failed, statusReason: null }).success).toBe(
      false,
    );
    expect(
      SourceControlConnectionSchema.safeParse({ ...github, statusReason: 'host_unavailable' })
        .success,
    ).toBe(false);
    const toInstall = {
      ...github,
      status: 'action_required',
      statusReason: 'install_required',
      details: { ...github.details, installations: [] },
    };
    expect(SourceControlConnectionSchema.safeParse(toInstall).success).toBe(true);
    // A reason a newer server knows parses too.
    expect(
      SourceControlConnectionSchema.safeParse({ ...toInstall, statusReason: 'billing_required' })
        .success,
    ).toBe(true);
    expect(SOURCE_CONTROL_STATUS_REASONS).toContain('authorization_required');
    expect(SOURCE_CONTROL_STATUS_REASONS).toContain('secret_damaged');
  });

  it('answer every error code with an HTTP status in an error body', () => {
    expect(Object.keys(SOURCE_CONTROL_ERROR_HTTP_STATUS).sort()).toEqual(
      [...SOURCE_CONTROL_ERROR_CODES].sort(),
    );
    expect(SOURCE_CONTROL_ERROR_HTTP_STATUS.admin_required).toBe(403);
    expect(SOURCE_CONTROL_ERROR_HTTP_STATUS.encryption_key_missing).toBe(409);
    const body = {
      statusCode: 409,
      error: 'Conflict',
      message: 'Set ORCH_ENVIRONMENT_KEY to store source control connections',
      code: 'encryption_key_missing',
    };
    expect(SourceControlApiErrorSchema.parse(body)).toEqual(body);
    expect(SourceControlApiErrorSchema.safeParse({ ...body, code: 'nope' }).success).toBe(false);
  });

  it('describe the providers and what the settings page needs', () => {
    const options = {
      publicOrigin: 'https://app.example.com',
      encryptionAvailable: true,
      providers: SOURCE_CONTROL_PROVIDERS.map((provider) => ({
        provider,
        ...SOURCE_CONTROL_PROVIDER_PROFILES[provider],
        capabilities: [...SOURCE_CONTROL_PROVIDER_PROFILES[provider].capabilities],
      })),
      github: { webhooks: true },
      gitlab: {
        redirectUri: `https://app.example.com${GITLAB_OAUTH_CALLBACK_PATH}`,
        scopes: [...GITLAB_OAUTH_SCOPES],
        externalBotScopes: [...GITLAB_EXTERNAL_BOT_OAUTH_SCOPES],
      },
    };
    expect(SourceControlOptionsSchema.parse(options)).toEqual(options);
    const withLaterProvider = {
      ...options,
      providers: [
        ...options.providers,
        {
          provider: 'heptapod',
          label: 'Heptapod',
          vcs: 'mercurial',
          capabilities: ['repository_fetch'],
          defaultBaseUrl: 'https://foss.heptapod.net',
          connectMethod: 'personal_token',
        },
      ],
      heptapod: { anything: true },
    };
    expect(SourceControlOptionsSchema.parse(withLaterProvider).providers).toHaveLength(3);
  });
});

describe('source control routes', () => {
  it('live under /api/source-control and the webhook paths, ids checked', () => {
    expect(SOURCE_CONTROL_API_PATH).toBe('/api/source-control');
    expect(SOURCE_CONTROL_CONNECTIONS_PATH).toBe('/api/source-control/connections');
    expect(SOURCE_CONTROL_OPTIONS_PATH).toBe('/api/source-control/options');
    expect(sourceControlConnectionPath(ID)).toBe(`/api/source-control/connections/${ID}`);
    expect(sourceControlCheckPath(ID)).toBe(`/api/source-control/connections/${ID}/check`);
    expect(GITHUB_APP_MANIFEST_PATH).toBe('/api/source-control/github/manifest');
    expect(GITHUB_APP_CALLBACK_PATH).toBe('/api/source-control/github/callback');
    expect(gitHubAppSetupPath(ID)).toBe(`/api/source-control/github/${ID}/setup`);
    expect(GITHUB_ENVIRONMENT_WEBHOOK_PATH).toBe('/api/webhooks/github');
    expect(gitHubAppWebhookPath(ID)).toBe(`/api/webhooks/github/${ID}`);
    expect(GITLAB_APPLICATIONS_PATH).toBe('/api/source-control/gitlab/applications');
    expect(gitLabAuthorizePath(ID)).toBe(`/api/source-control/gitlab/${ID}/authorize`);
    expect(GITLAB_OAUTH_CALLBACK_PATH).toBe('/api/source-control/gitlab/callback');
    for (const build of [
      sourceControlConnectionPath,
      sourceControlCheckPath,
      gitHubAppSetupPath,
      gitHubAppWebhookPath,
      gitLabAuthorizePath,
    ]) {
      expect(() => build('../../admin')).toThrow();
    }
  });

  it('never name the product', () => {
    const paths = [
      SOURCE_CONTROL_API_PATH,
      SOURCE_CONTROL_CONNECTIONS_PATH,
      SOURCE_CONTROL_OPTIONS_PATH,
      GITHUB_APP_MANIFEST_PATH,
      GITHUB_APP_CALLBACK_PATH,
      gitHubAppSetupPath(ID),
      gitHubAppWebhookPath(ID),
      GITLAB_APPLICATIONS_PATH,
      gitLabAuthorizePath(ID),
      GITLAB_OAUTH_CALLBACK_PATH,
      SOURCE_CONTROL_SETTINGS_PAGE_PATH,
    ];
    for (const path of paths) {
      expect(path.toLowerCase()).not.toContain(APP_SLUG.toLowerCase());
    }
  });

  it('use single-use states of 256 bits in base64url', () => {
    expect(SourceControlStateSchema.parse(STATE)).toBe(STATE);
    expect(SourceControlStateSchema.safeParse(`${STATE}=`).success).toBe(false);
    expect(SourceControlStateSchema.safeParse(STATE.slice(1)).success).toBe(false);
    expect(SourceControlStateSchema.safeParse(`${STATE.slice(1)}/`).success).toBe(false);
  });

  it('send the browser back to the settings page with the outcome or the error', () => {
    expect(sourceControlSettingsUrl({})).toBe('/settings/source-control');
    expect(sourceControlSettingsUrl({ connection: ID, outcome: 'installed' })).toBe(
      `/settings/source-control?connection=${ID}&outcome=installed`,
    );
    expect(sourceControlSettingsUrl({ error: 'state_expired' })).toBe(
      '/settings/source-control?error=state_expired',
    );
    expect(SourceControlRedirectQuerySchema.parse({ connection: ID, error: 'state_used' })).toEqual(
      { connection: ID, error: 'state_used' },
    );
    // A newer server's code, or a value typed by hand, reads as absent.
    expect(
      SourceControlRedirectQuerySchema.parse({
        connection: 'x',
        outcome: 'later',
        error: 'new_code',
      }),
    ).toEqual({ connection: undefined, outcome: undefined, error: undefined });
    expect(SOURCE_CONTROL_CALLBACK_ERROR_CODES).toContain('conversion_failed');
  });
});

describe('the GitHub App manifest flow', () => {
  const manifest = buildGitHubAppManifest({
    name: defaultGitHubAppName('k3v9q2xa'),
    publicOrigin: 'https://app.example.com/',
    connectionId: ID,
  });

  it('builds a manifest whose URLs are all on the server', () => {
    expect(GitHubAppManifestSchema.parse(manifest)).toEqual(manifest);
    expect(manifest).toMatchObject({
      name: `${APP_DISPLAY_NAME}-k3v9q2xa`,
      url: 'https://app.example.com',
      public: false,
      redirect_url: 'https://app.example.com/api/source-control/github/callback',
      setup_url: `https://app.example.com/api/source-control/github/${ID}/setup`,
      setup_on_update: true,
      request_oauth_on_install: false,
      hook_attributes: { url: `https://app.example.com/api/webhooks/github/${ID}`, active: true },
    });
    expect(manifest.description).toContain('app.example.com');
  });

  it('asks the permissions the product uses and no more, and only events they cover', () => {
    expect(manifest.default_permissions).toEqual({
      issues: 'write',
      contents: 'write',
      pull_requests: 'write',
      checks: 'read',
      statuses: 'read',
      metadata: 'read',
    });
    expect(manifest.default_permissions).toEqual(GITHUB_APP_PERMISSIONS);
    expect(Object.keys(manifest.default_permissions)).not.toContain('actions');
    expect(Object.keys(manifest.default_permissions)).not.toContain('workflows');
    // Each event and the permission GitHub requires for it.
    const needs: Record<(typeof GITHUB_APP_EVENTS)[number], keyof typeof GITHUB_APP_PERMISSIONS> = {
      pull_request: 'pull_requests',
      pull_request_review: 'pull_requests',
      pull_request_review_comment: 'pull_requests',
      pull_request_review_thread: 'pull_requests',
      check_run: 'checks',
      check_suite: 'checks',
      status: 'statuses',
      push: 'contents',
      issues: 'issues',
    };
    expect([...manifest.default_events].sort()).toEqual(Object.keys(needs).sort());
    for (const event of manifest.default_events) {
      expect(manifest.default_permissions[needs[event]]).toBeDefined();
    }
  });

  it('refuses a manifest that asks for more', () => {
    const withActions = {
      ...manifest,
      default_permissions: { ...manifest.default_permissions, actions: 'read' },
    };
    expect(GitHubAppManifestSchema.safeParse(withActions).success).toBe(false);
    const writeChecks = {
      ...manifest,
      default_permissions: { ...manifest.default_permissions, checks: 'write' },
    };
    expect(GitHubAppManifestSchema.safeParse(writeChecks).success).toBe(false);
    expect(GitHubAppManifestSchema.safeParse({ ...manifest, public: true }).success).toBe(false);
    expect(
      GitHubAppManifestSchema.safeParse({ ...manifest, default_events: ['deployment'] }).success,
    ).toBe(false);
  });

  it('leaves the webhook inactive for a server on plain http', () => {
    const publicHttp = buildGitHubAppManifest({
      name: 'Public App',
      publicOrigin: 'http://app.example.com',
      connectionId: ID,
    });
    expect(publicHttp.hook_attributes).toEqual({
      url: `http://app.example.com/api/webhooks/github/${ID}`,
      active: false,
    });
  });

  it('accepts a manifest without a webhook', () => {
    const local = buildGitHubAppManifest({
      name: 'Local App',
      publicOrigin: 'http://localhost:3000',
      connectionId: ID,
      includeWebhook: false,
    });
    expect(local).not.toHaveProperty('hook_attributes');
    expect(local.default_events).toEqual([]);
    expect(GitHubAppManifestSchema.parse(local)).toEqual(local);
  });

  it('keeps App names within GitHub limit', () => {
    expect(defaultGitHubAppName('k3v9q2xa').length).toBeLessThanOrEqual(MAX_GITHUB_APP_NAME_LENGTH);
    expect(defaultGitHubAppName('x'.repeat(60))).toHaveLength(MAX_GITHUB_APP_NAME_LENGTH);
    const long = buildGitHubAppManifest({
      name: 'n'.repeat(80),
      publicOrigin: 'https://app.example.com',
      connectionId: ID,
    });
    expect(long.name).toHaveLength(MAX_GITHUB_APP_NAME_LENGTH);
  });

  it('posts to the account or organisation page, on github.com or an Enterprise Server', () => {
    expect(gitHubAppManifestPostUrl(GITHUB_COM_BASE_URL, null, STATE)).toBe(
      `https://github.com/settings/apps/new?state=${STATE}`,
    );
    expect(gitHubAppManifestPostUrl(GITHUB_COM_BASE_URL, 'example', STATE)).toBe(
      `https://github.com/organizations/example/settings/apps/new?state=${STATE}`,
    );
    expect(gitHubAppManifestPostUrl('https://ghe.example.com', null, STATE)).toBe(
      `https://ghe.example.com/settings/apps/new?state=${STATE}`,
    );
    expect(gitHubAppInstallUrl('https://github.com/apps/orchestrator-k3v9q2xa/')).toBe(
      'https://github.com/apps/orchestrator-k3v9q2xa/installations/new',
    );
  });

  it('starts from a request with defaults, and answers what the browser posts', () => {
    expect(StartGitHubAppRequestSchema.parse({})).toEqual({
      baseUrl: GITHUB_COM_BASE_URL,
      organization: null,
      appName: null,
    });
    expect(
      StartGitHubAppRequestSchema.parse({
        baseUrl: 'https://GHE.example.com/',
        organization: 'example',
        appName: '  Agents  ',
      }),
    ).toEqual({ baseUrl: 'https://ghe.example.com', organization: 'example', appName: 'Agents' });
    for (const body of [
      { organization: '../evil' },
      { organization: 'a b' },
      { appName: 'n'.repeat(MAX_GITHUB_APP_NAME_LENGTH + 1) },
      { appName: 'line\nbreak' },
      { baseUrl: 'http://github.com' },
    ]) {
      expect(StartGitHubAppRequestSchema.safeParse(body).success, JSON.stringify(body)).toBe(false);
    }
    const start = {
      connectionId: ID,
      postUrl: gitHubAppManifestPostUrl(GITHUB_COM_BASE_URL, null, STATE),
      manifest,
      state: STATE,
      expiresAt: new Date(Date.parse(TS) + GITHUB_MANIFEST_STATE_TTL_MS).toISOString(),
    };
    expect(GitHubManifestStartSchema.parse(start)).toEqual(start);
  });

  it('reads the callback and the setup queries', () => {
    expect(GitHubAppCallbackQuerySchema.parse({ code: 'a180b1a3d263', state: STATE })).toEqual({
      code: 'a180b1a3d263',
      state: STATE,
    });
    expect(GitHubAppCallbackQuerySchema.safeParse({ code: 'a/b', state: STATE }).success).toBe(
      false,
    );
    expect(GitHubAppCallbackQuerySchema.safeParse({ code: 'abc' }).success).toBe(false);
    expect(
      GitHubAppSetupQuerySchema.parse({ installation_id: '4242', setup_action: 'install' }),
    ).toEqual({ installation_id: '4242', setup_action: 'install' });
    expect(GitHubAppSetupQuerySchema.parse({ installation_id: 'x' })).toEqual({
      installation_id: undefined,
    });
  });
});

describe('GitLab OAuth', () => {
  it('registers an application with a write-only secret', () => {
    const body = { applicationId: 'a'.repeat(64), secret: `gloas-${'b'.repeat(64)}` };
    expect(RegisterGitLabRequestSchema.parse(body)).toEqual({
      ...body,
      baseUrl: GITLAB_COM_BASE_URL,
      displayName: null,
      pushThroughExternalBots: false,
    });
    expect(
      RegisterGitLabRequestSchema.parse({ ...body, pushThroughExternalBots: true })
        .pushThroughExternalBots,
    ).toBe(true);
    expect(
      RegisterGitLabRequestSchema.parse({ ...body, baseUrl: 'https://GitLab.example.com/' })
        .baseUrl,
    ).toBe('https://gitlab.example.com');
    for (const bad of [
      { ...body, secret: 'short' },
      { ...body, secret: 'with space inside' },
      { ...body, applicationId: '' },
      { ...body, applicationId: 'a/b' },
      { ...body, baseUrl: 'https://example.com/gitlab' },
      { applicationId: body.applicationId },
    ]) {
      expect(RegisterGitLabRequestSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('asks the api scope, and admin_mode too for push through External bots', () => {
    expect(GITLAB_OAUTH_SCOPES).toEqual(['api']);
    expect(GITLAB_EXTERNAL_BOT_OAUTH_SCOPES).toEqual(['api', 'admin_mode']);
    const scopeOf = (pushThroughExternalBots: boolean) =>
      new URL(
        gitLabAuthorizeUrl({
          baseUrl: 'https://gitlab.example.com',
          applicationId: 'app-id',
          redirectUri: `https://app.example.com${GITLAB_OAUTH_CALLBACK_PATH}`,
          state: STATE,
          codeChallenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
          pushThroughExternalBots,
        }),
      ).searchParams.get('scope');
    expect(scopeOf(false)).toBe('api');
    expect(scopeOf(true)).toBe('api admin_mode');
  });

  it('builds the authorization URL with PKCE', () => {
    const url = new URL(
      gitLabAuthorizeUrl({
        baseUrl: 'https://gitlab.example.com',
        applicationId: 'app-id',
        redirectUri: `https://app.example.com${GITLAB_OAUTH_CALLBACK_PATH}`,
        state: STATE,
        codeChallenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
      }),
    );
    expect(url.origin + url.pathname).toBe('https://gitlab.example.com/oauth/authorize');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: 'app-id',
      redirect_uri: 'https://app.example.com/api/source-control/gitlab/callback',
      response_type: 'code',
      state: STATE,
      scope: 'api',
      code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
      code_challenge_method: 'S256',
    });
    expect(gitLabApplicationsUrl(GITLAB_COM_BASE_URL)).toBe(
      'https://gitlab.com/-/user_settings/applications',
    );
    const start = { authorizeUrl: url.toString(), state: STATE, expiresAt: TS };
    expect(GitLabAuthorizationStartSchema.parse(start)).toEqual(start);
  });

  it('reads the callback leniently, so a bad one becomes a redirect', () => {
    expect(GitLabCallbackQuerySchema.parse({ code: 'abc', state: STATE })).toEqual({
      code: 'abc',
      state: STATE,
    });
    expect(GitLabCallbackQuerySchema.parse({ error: 'access_denied', state: STATE })).toEqual({
      error: 'access_denied',
      state: STATE,
    });
    expect(GitLabCallbackQuerySchema.parse({ state: ['a', 'b'] })).toEqual({ state: undefined });
  });
});

describe('which connection serves a repository', () => {
  it('names a GitHub repository on exactly its host', () => {
    const of = (url: string) => sourceControlRepositoryOf('github', 'github.com', url);
    expect(of('https://github.com/example/cctf-2')).toEqual({ owner: 'example', name: 'cctf-2' });
    expect(of('https://GitHub.com/example/cctf-2.git/')).toEqual({
      owner: 'example',
      name: 'cctf-2',
    });
    for (const url of [
      'https://www.github.com/example/cctf-2',
      'https://github.com:8443/example/cctf-2',
      'http://github.com/example/cctf-2',
      'https://user@github.com/example/cctf-2',
      'https://github.com/example/cctf-2?tab=x',
      'https://github.com/example',
      'https://github.com/example/cctf-2/tree/main',
      'https://github.com/example/..',
      'https://github.com.evil.example/example/cctf-2',
    ]) {
      expect(of(url), url).toBeNull();
    }
  });

  it('names a GitLab project under nested groups', () => {
    const of = (url: string) => sourceControlRepositoryOf('gitlab', 'gitlab.example.com', url);
    expect(of('https://gitlab.example.com/group/sub/project.git')).toEqual({
      owner: 'group/sub',
      name: 'project',
    });
    expect(of('https://gitlab.example.com/user/project')).toEqual({
      owner: 'user',
      name: 'project',
    });
    const deep = `https://gitlab.example.com/${Array.from({ length: 20 }, (_, i) => `g${i}`).join('/')}/p`;
    expect(of(deep)?.name).toBe('p');
    for (const url of [
      'https://gitlab.example.com/project',
      'https://gitlab.example.com/group/project/-/merge_requests/1',
      'https://gitlab.example.com/group/project.atom',
      'https://gitlab.example.com/group/-project',
      `https://gitlab.example.com/${Array.from({ length: 21 }, (_, i) => `g${i}`).join('/')}/p`,
      'https://gitlab.com/group/project',
    ]) {
      expect(of(url), url).toBeNull();
    }
  });

  it('names nothing for a provider this version does not know', () => {
    expect(
      sourceControlRepositoryOf('heptapod', 'foss.heptapod.net', 'https://foss.heptapod.net/a/b'),
    ).toBeNull();
  });

  const candidate = (overrides: Partial<SourceControlCandidate>): SourceControlCandidate => ({
    id: ID,
    provider: 'github',
    source: 'settings',
    repositoryHost: 'github.com',
    createdAt: TS,
    reach: [],
    ...overrides,
  });
  const all = (account: string): SourceControlAccountReach => ({ account, repositories: 'all' });

  it('is not configured when no connection is on the host', () => {
    expect(selectSourceControlConnection('https://github.com/example/cctf-2', [])).toBeNull();
    expect(
      rankSourceControlConnections('https://elsewhere.example/example/cctf-2', [
        candidate({ reach: [all('example')] }),
      ]),
    ).toEqual([]);
    expect(
      selectSourceControlConnection('https://gitlab.com/example/cctf-2', [
        candidate({ reach: [all('example')] }),
      ]),
    ).toBeNull();
    // A provider this version does not know never serves a repository.
    expect(
      selectSourceControlConnection('https://github.com/example/cctf-2', [
        candidate({ provider: 'heptapod', reach: null }),
      ]),
    ).toBeNull();
  });

  it('tell how well an App reaches the repository itself', () => {
    const repository = { owner: 'example', name: 'cctf-2' };
    expect(sourceControlCoverage(null, repository)).toBe('repository');
    expect(sourceControlCoverage([all('Example')], repository)).toBe('repository');
    expect(
      sourceControlCoverage([{ account: 'example', repositories: ['CCTF-2'] }], repository),
    ).toBe('repository');
    expect(sourceControlCoverage([{ account: 'example', repositories: null }], repository)).toBe(
      'account',
    );
    expect(
      sourceControlCoverage([{ account: 'example', repositories: ['other'] }], repository),
    ).toBe('none');
    expect(sourceControlCoverage([all('someone-else')], repository)).toBe('none');
    expect(sourceControlCoverage([], repository)).toBe('none');
  });

  it('prefer the App installed on the repository, whatever the order', () => {
    const elsewhere = candidate({ id: ID, reach: [all('someone-else')] });
    const installed = candidate({ id: OTHER_ID, reach: [all('Example')] });
    for (const list of [
      [elsewhere, installed],
      [installed, elsewhere],
    ]) {
      expect(selectSourceControlConnection('https://github.com/example/cctf-2', list)).toEqual({
        connection: installed,
        repository: { owner: 'example', name: 'cctf-2' },
        coverage: 'repository',
      });
    }
  });

  it('keep the environment App for the repositories a settings App does not include', () => {
    // The organisation keeps its environment App on every repository and
    // installs a new settings App on one repository only.
    const environment = candidate({
      id: ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
      source: 'environment',
      reach: [all('example'), all('legacy')],
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const settings = candidate({
      id: OTHER_ID,
      reach: [{ account: 'example', repositories: ['new-one'] }],
    });
    const pick = (url: string) =>
      selectSourceControlConnection(url, [settings, environment])?.connection;
    expect(pick('https://github.com/example/new-one')).toBe(settings);
    expect(pick('https://github.com/example/older-private')).toBe(environment);
    expect(pick('https://github.com/legacy/tool')).toBe(environment);
  });

  it('list every same-host connection in order, for the fallback to the next', () => {
    const unknownSelection = candidate({
      id: ID,
      reach: [{ account: 'example', repositories: null }],
    });
    const environment = candidate({
      id: ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
      source: 'environment',
      reach: [{ account: 'example', repositories: null }],
    });
    const nowhere = candidate({ id: OTHER_ID, reach: [] });
    const elsewhere = candidate({
      id: OTHER_ID,
      provider: 'gitlab',
      repositoryHost: 'gitlab.com',
      reach: null,
    });
    const ranked = rankSourceControlConnections('https://github.com/example/cctf-2', [
      nowhere,
      environment,
      elsewhere,
      unknownSelection,
    ]);
    expect(ranked.map((match) => [match.connection, match.coverage])).toEqual([
      [unknownSelection, 'account'],
      [environment, 'account'],
      [nowhere, 'none'],
    ]);
  });

  it('break ties by age, then by id', () => {
    const older = candidate({ id: OTHER_ID, reach: [all('example')], createdAt: TS });
    const newer = candidate({
      id: ID,
      reach: [all('example')],
      createdAt: '2026-12-12T22:00:00.000Z',
    });
    expect(
      selectSourceControlConnection('https://github.com/example/x', [newer, older])?.connection,
    ).toBe(older);
    const twin = candidate({ id: OTHER_ID, reach: [all('example')] });
    const first = candidate({ id: ID, reach: [all('example')] });
    expect(
      selectSourceControlConnection('https://github.com/example/x', [twin, first])?.connection,
    ).toBe(first);
  });

  it('still choose an App installed nowhere when it is the host only one', () => {
    const lonely = candidate({ reach: [] });
    expect(selectSourceControlConnection('https://github.com/example/x', [lonely])).toMatchObject({
      connection: lonely,
      coverage: 'none',
    });
  });

  it('let a GitLab connection serve whatever its user reaches on its host', () => {
    const lab = candidate({
      provider: 'gitlab',
      repositoryHost: 'gitlab.example.com',
      reach: null,
    });
    expect(
      selectSourceControlConnection('https://gitlab.example.com/group/sub/project', [
        candidate({ reach: [all('group')] }),
        lab,
      ]),
    ).toEqual({
      connection: lab,
      repository: { owner: 'group/sub', name: 'project' },
      coverage: 'repository',
    });
  });
});

describe('compatibility of the bodies this change extends', () => {
  it('reads a user of an older server as not an admin', () => {
    const me = MeSchema.parse({ id: ID, email: 'admin@example.com' });
    expect(me).toEqual({ id: ID, email: 'admin@example.com' });
    expect(me.admin === true).toBe(false);
    expect(MeSchema.parse({ id: ID, email: 'admin@example.com', admin: true }).admin).toBe(true);
  });

  it('reads a project of an older server without source control, and a newer one with it', () => {
    const project = {
      id: ID,
      name: 'cctf-2',
      repoUrl: 'https://gitlab.example.com/group/cctf-2.git',
      defaultBranch: 'main',
      branchPrefix: 'orch',
      color: '#336699',
      initial: 'C',
      createdAt: TS,
      updatedAt: TS,
    };
    expect(ProjectSchema.parse(project).sourceControl).toBeUndefined();
    const served = {
      ...project,
      sourceControl: {
        connectionId: OTHER_ID,
        provider: 'gitlab',
        vcs: 'git',
        displayName: 'gitlab.example.com',
        status: 'connected',
        capabilities: ['repository_fetch', 'change_requests'],
        limitations: [
          { capability: 'repository_push', reason: 'push_not_confined', message: null },
        ],
      },
    };
    expect(ProjectSchema.parse(served).sourceControl).toEqual(served.sourceControl);
    expect(ProjectSchema.parse({ ...project, sourceControl: null }).sourceControl).toBeNull();
  });
});
