import { describe, expect, it } from 'vitest';
import {
  APP_DISPLAY_NAME,
  APP_SLUG,
  buildGitHubAppManifest,
  defaultGitHubAppName,
  ENVIRONMENT_GIT_HOST_CONNECTION_ID,
  GIT_HOST_CALLBACK_ERROR_CODES,
  GIT_HOST_ERROR_CODES,
  GIT_HOST_ERROR_HTTP_STATUS,
  GIT_HOST_OPTIONS_PATH,
  GIT_HOSTS_API_PATH,
  GIT_HOSTS_SETTINGS_PAGE_PATH,
  GITHUB_APP_CALLBACK_PATH,
  GITHUB_APP_EVENTS,
  GITHUB_APP_MANIFEST_PATH,
  GITHUB_APP_PERMISSIONS,
  GITHUB_COM_API_URL,
  GITHUB_COM_BASE_URL,
  GITHUB_ENVIRONMENT_WEBHOOK_PATH,
  GITHUB_MANIFEST_STATE_TTL_MS,
  GitHostApiErrorSchema,
  GitHostBaseUrlSchema,
  type GitHostCandidate,
  gitHostCheckPath,
  type GitHostConnection,
  gitHostConnectionPath,
  GitHostConnectionListSchema,
  GitHostConnectionSchema,
  GitHostOptionsSchema,
  GitHostRedirectQuerySchema,
  gitHostRepositoryOf,
  gitHostsSettingsUrl,
  GitHostStateSchema,
  gitHostWebHost,
  GitHubAppCallbackQuerySchema,
  gitHubAppInstallUrl,
  GitHubAppManifestSchema,
  gitHubAppManifestPostUrl,
  gitHubAppSetupPath,
  GitHubAppSetupQuerySchema,
  gitHubApiUrl,
  gitHubAppWebhookPath,
  GitHubManifestStartSchema,
  GITLAB_COM_BASE_URL,
  GITLAB_CONNECTIONS_PATH,
  GITLAB_OAUTH_CALLBACK_PATH,
  GITLAB_OAUTH_SCOPES,
  gitLabApiUrl,
  gitLabApplicationsUrl,
  GitLabAuthorizationStartSchema,
  gitLabAuthorizePath,
  gitLabAuthorizeUrl,
  GitLabCallbackQuerySchema,
  IdSchema,
  MAX_GITHUB_APP_NAME_LENGTH,
  MeSchema,
  normalizeGitHostBaseUrl,
  ProjectSchema,
  RegisterGitLabRequestSchema,
  selectGitHostConnection,
  StartGitHubAppRequestSchema,
} from './index.js';

const ID = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f';
const OTHER_ID = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e71';
const TS = '2026-12-12T21:00:00.000Z';
const STATE = 'Q2hhbmdlIG1lOiAzMiByYW5kb20gYnl0ZXMgaGVyZSE';

const github: GitHostConnection = {
  id: ID,
  kind: 'github',
  source: 'settings',
  displayName: 'Orchestrator-k3v9q2xa',
  baseUrl: 'https://github.com',
  webHost: 'github.com',
  apiUrl: 'https://api.github.com',
  status: 'connected',
  statusReason: null,
  statusMessage: null,
  github: {
    appId: '123456',
    slug: 'orchestrator-k3v9q2xa',
    name: 'Orchestrator-k3v9q2xa',
    owner: 'octocat',
    htmlUrl: 'https://github.com/apps/orchestrator-k3v9q2xa',
    installUrl: 'https://github.com/apps/orchestrator-k3v9q2xa/installations/new',
    webhooks: true,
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
  gitlab: null,
  createdAt: TS,
  updatedAt: TS,
  checkedAt: TS,
};

const gitlab: GitHostConnection = {
  id: OTHER_ID,
  kind: 'gitlab',
  source: 'settings',
  displayName: 'gitlab.example.com',
  baseUrl: 'https://gitlab.example.com',
  webHost: 'gitlab.example.com',
  apiUrl: 'https://gitlab.example.com/api/v4',
  status: 'connected',
  statusReason: null,
  statusMessage: null,
  github: null,
  gitlab: {
    applicationId: 'a'.repeat(64),
    scopes: ['api'],
    user: {
      id: '17',
      username: 'maintainer',
      name: 'A Maintainer',
      webUrl: 'https://gitlab.example.com/maintainer',
    },
    authorizedAt: TS,
  },
  createdAt: TS,
  updatedAt: TS,
  checkedAt: TS,
};

describe('git host base URLs', () => {
  it('normalise to an origin: lowercase host, no default port, no trailing slash', () => {
    expect(normalizeGitHostBaseUrl('https://GitLab.Example.com/')).toBe(
      'https://gitlab.example.com',
    );
    expect(normalizeGitHostBaseUrl(' https://ghe.example.com:443 ')).toBe(
      'https://ghe.example.com',
    );
    expect(normalizeGitHostBaseUrl('https://ghe.example.com:8443')).toBe(
      'https://ghe.example.com:8443',
    );
    expect(GitHostBaseUrlSchema.parse('https://GITHUB.com')).toBe(GITHUB_COM_BASE_URL);
  });

  it('accept plain http only to the machine itself', () => {
    expect(normalizeGitHostBaseUrl('http://127.0.0.1:4010')).toBe('http://127.0.0.1:4010');
    expect(normalizeGitHostBaseUrl('http://localhost:4010')).toBe('http://localhost:4010');
    expect(normalizeGitHostBaseUrl('http://[::1]:4010')).toBe('http://[::1]:4010');
    expect(normalizeGitHostBaseUrl('http://gitlab.example.com')).toBeNull();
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
      expect(normalizeGitHostBaseUrl(text), text).toBeNull();
      expect(GitHostBaseUrlSchema.safeParse(text).success, text).toBe(false);
    }
  });

  it('give the host of repository URLs and the API of each kind', () => {
    expect(gitHostWebHost('https://ghe.example.com:8443')).toBe('ghe.example.com:8443');
    expect(gitHubApiUrl(GITHUB_COM_BASE_URL)).toBe(GITHUB_COM_API_URL);
    expect(gitHubApiUrl('https://ghe.example.com')).toBe('https://ghe.example.com/api/v3');
    expect(gitLabApiUrl(GITLAB_COM_BASE_URL)).toBe('https://gitlab.com/api/v4');
  });
});

describe('git host connections', () => {
  it('parse a GitHub and a GitLab connection as the API returns them', () => {
    expect(GitHostConnectionSchema.parse(github)).toEqual(github);
    expect(GitHostConnectionSchema.parse(gitlab)).toEqual(gitlab);
    expect(GitHostConnectionListSchema.parse([github, gitlab])).toHaveLength(2);
  });

  it('give the environment App a fixed id that is a valid UUID', () => {
    expect(IdSchema.parse(ENVIRONMENT_GIT_HOST_CONNECTION_ID)).toBe(
      ENVIRONMENT_GIT_HOST_CONNECTION_ID,
    );
    const environment = {
      ...github,
      id: ENVIRONMENT_GIT_HOST_CONNECTION_ID,
      source: 'environment',
      // An environment App configured with a client id and a plain http API (tests).
      apiUrl: 'http://127.0.0.1:4010',
      github: { ...github.github, appId: 'Iv1.0123456789abcdef', slug: null, htmlUrl: null },
    };
    expect(GitHostConnectionSchema.safeParse(environment).success).toBe(true);
  });

  it('refuse any field that could carry a secret, at every level', () => {
    const leaks: unknown[] = [
      { ...github, privateKey: '-----BEGIN RSA PRIVATE KEY-----' },
      { ...github, github: { ...github.github, webhookSecret: 'x'.repeat(20) } },
      { ...github, github: { ...github.github, clientSecret: 'x'.repeat(20) } },
      {
        ...github,
        github: {
          ...github.github,
          installations: [{ ...github.github?.installations[0], token: 'ghs_x' }],
        },
      },
      { ...gitlab, gitlab: { ...gitlab.gitlab, secret: 'gloas-x' } },
      { ...gitlab, gitlab: { ...gitlab.gitlab, accessToken: 'x'.repeat(64) } },
      { ...gitlab, gitlab: { ...gitlab.gitlab, refreshToken: 'x'.repeat(64) } },
      { ...gitlab, gitlab: { ...gitlab.gitlab, user: { ...gitlab.gitlab?.user, token: 'x' } } },
    ];
    for (const leak of leaks) {
      expect(GitHostConnectionSchema.safeParse(leak).success).toBe(false);
    }
  });

  it('carry the details of their own kind only', () => {
    expect(GitHostConnectionSchema.safeParse({ ...github, kind: 'gitlab' }).success).toBe(false);
    expect(GitHostConnectionSchema.safeParse({ ...github, gitlab: gitlab.gitlab }).success).toBe(
      false,
    );
    expect(GitHostConnectionSchema.safeParse({ ...gitlab, gitlab: null }).success).toBe(false);
  });

  it('have a reason exactly when in error', () => {
    const failed = {
      ...gitlab,
      status: 'error',
      statusReason: 'authorization_revoked',
      statusMessage: 'invalid_grant',
    };
    expect(GitHostConnectionSchema.safeParse(failed).success).toBe(true);
    expect(GitHostConnectionSchema.safeParse({ ...failed, statusReason: null }).success).toBe(
      false,
    );
    expect(
      GitHostConnectionSchema.safeParse({ ...github, statusReason: 'host_unavailable' }).success,
    ).toBe(false);
    expect(
      GitHostConnectionSchema.safeParse({
        ...github,
        status: 'pending_install',
        github: { ...github.github, installations: [] },
      }).success,
    ).toBe(true);
  });

  it('answer every error code with an HTTP status in an error body', () => {
    expect(Object.keys(GIT_HOST_ERROR_HTTP_STATUS).sort()).toEqual(
      [...GIT_HOST_ERROR_CODES].sort(),
    );
    expect(GIT_HOST_ERROR_HTTP_STATUS.admin_required).toBe(403);
    expect(GIT_HOST_ERROR_HTTP_STATUS.encryption_key_missing).toBe(409);
    const body = {
      statusCode: 409,
      error: 'Conflict',
      message: 'Set ORCH_ENVIRONMENT_KEY to store git host connections',
      code: 'encryption_key_missing',
    };
    expect(GitHostApiErrorSchema.parse(body)).toEqual(body);
    expect(GitHostApiErrorSchema.safeParse({ ...body, code: 'nope' }).success).toBe(false);
  });

  it('describe what the settings page needs', () => {
    const options = {
      publicOrigin: 'https://app.example.com',
      encryptionAvailable: true,
      githubWebhooks: true,
      gitlabRedirectUri: `https://app.example.com${GITLAB_OAUTH_CALLBACK_PATH}`,
      gitlabScopes: [...GITLAB_OAUTH_SCOPES],
    };
    expect(GitHostOptionsSchema.parse(options)).toEqual(options);
  });
});

describe('git host routes', () => {
  it('live under /api/git-hosts and the webhook paths, ids checked', () => {
    expect(GIT_HOSTS_API_PATH).toBe('/api/git-hosts');
    expect(GIT_HOST_OPTIONS_PATH).toBe('/api/git-hosts/options');
    expect(gitHostConnectionPath(ID)).toBe(`/api/git-hosts/${ID}`);
    expect(gitHostCheckPath(ID)).toBe(`/api/git-hosts/${ID}/check`);
    expect(GITHUB_APP_MANIFEST_PATH).toBe('/api/git-hosts/github/manifest');
    expect(GITHUB_APP_CALLBACK_PATH).toBe('/api/git-hosts/github/callback');
    expect(gitHubAppSetupPath(ID)).toBe(`/api/git-hosts/github/${ID}/setup`);
    expect(GITHUB_ENVIRONMENT_WEBHOOK_PATH).toBe('/api/webhooks/github');
    expect(gitHubAppWebhookPath(ID)).toBe(`/api/webhooks/github/${ID}`);
    expect(GITLAB_CONNECTIONS_PATH).toBe('/api/git-hosts/gitlab');
    expect(gitLabAuthorizePath(ID)).toBe(`/api/git-hosts/gitlab/${ID}/authorize`);
    expect(GITLAB_OAUTH_CALLBACK_PATH).toBe('/api/git-hosts/gitlab/callback');
    for (const build of [
      gitHostConnectionPath,
      gitHostCheckPath,
      gitHubAppSetupPath,
      gitHubAppWebhookPath,
      gitLabAuthorizePath,
    ]) {
      expect(() => build('../../admin')).toThrow();
    }
  });

  it('never name the product', () => {
    const paths = [
      GIT_HOSTS_API_PATH,
      GIT_HOST_OPTIONS_PATH,
      GITHUB_APP_MANIFEST_PATH,
      GITHUB_APP_CALLBACK_PATH,
      gitHubAppSetupPath(ID),
      gitHubAppWebhookPath(ID),
      GITLAB_CONNECTIONS_PATH,
      gitLabAuthorizePath(ID),
      GITLAB_OAUTH_CALLBACK_PATH,
      GIT_HOSTS_SETTINGS_PAGE_PATH,
    ];
    for (const path of paths) {
      expect(path.toLowerCase()).not.toContain(APP_SLUG.toLowerCase());
    }
  });

  it('use single-use states of 256 bits in base64url', () => {
    expect(GitHostStateSchema.parse(STATE)).toBe(STATE);
    expect(GitHostStateSchema.safeParse(`${STATE}=`).success).toBe(false);
    expect(GitHostStateSchema.safeParse(STATE.slice(1)).success).toBe(false);
    expect(GitHostStateSchema.safeParse(`${STATE.slice(1)}/`).success).toBe(false);
  });

  it('send the browser back to the settings page with the outcome or the error', () => {
    expect(gitHostsSettingsUrl({})).toBe('/settings/git-hosts');
    expect(gitHostsSettingsUrl({ connection: ID, outcome: 'installed' })).toBe(
      `/settings/git-hosts?connection=${ID}&outcome=installed`,
    );
    expect(gitHostsSettingsUrl({ error: 'state_expired' })).toBe(
      '/settings/git-hosts?error=state_expired',
    );
    expect(GitHostRedirectQuerySchema.parse({ connection: ID, error: 'state_used' })).toEqual({
      connection: ID,
      error: 'state_used',
    });
    // A newer server's code, or a value typed by hand, reads as absent.
    expect(
      GitHostRedirectQuerySchema.parse({ connection: 'x', outcome: 'later', error: 'new_code' }),
    ).toEqual({ connection: undefined, outcome: undefined, error: undefined });
    expect(GIT_HOST_CALLBACK_ERROR_CODES).toContain('conversion_failed');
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
      redirect_url: 'https://app.example.com/api/git-hosts/github/callback',
      setup_url: `https://app.example.com/api/git-hosts/github/${ID}/setup`,
      setup_on_update: true,
      request_oauth_on_install: false,
      hook_attributes: { url: `https://app.example.com/api/webhooks/github/${ID}`, active: true },
    });
    expect(manifest.description).toContain('app.example.com');
  });

  it('asks the permissions the product uses and no more, and only events they cover', () => {
    expect(manifest.default_permissions).toEqual({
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
      GitHubAppManifestSchema.safeParse({ ...manifest, default_events: ['issues'] }).success,
    ).toBe(false);
  });

  it('leaves the webhook inactive for a server on plain http', () => {
    const local = buildGitHubAppManifest({
      name: 'local',
      publicOrigin: 'http://localhost:3000',
      connectionId: ID,
    });
    expect(local.hook_attributes).toEqual({
      url: `http://localhost:3000/api/webhooks/github/${ID}`,
      active: false,
    });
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
    });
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

  it('asks the api scope only', () => {
    expect(GITLAB_OAUTH_SCOPES).toEqual(['api']);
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
      redirect_uri: 'https://app.example.com/api/git-hosts/gitlab/callback',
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

describe('which host serves a repository', () => {
  it('names a GitHub repository on exactly its host', () => {
    const of = (url: string) => gitHostRepositoryOf('github', 'github.com', url);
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
    const of = (url: string) => gitHostRepositoryOf('gitlab', 'gitlab.example.com', url);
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

  const candidate = (overrides: Partial<GitHostCandidate>): GitHostCandidate => ({
    id: ID,
    kind: 'github',
    source: 'settings',
    webHost: 'github.com',
    createdAt: TS,
    accounts: [],
    ...overrides,
  });

  it('is not configured when no connection is on the host', () => {
    expect(selectGitHostConnection('https://github.com/example/cctf-2', [])).toBeNull();
    expect(
      selectGitHostConnection('https://elsewhere.example/example/cctf-2', [
        candidate({ accounts: ['example'] }),
      ]),
    ).toBeNull();
    expect(
      selectGitHostConnection('https://gitlab.com/example/cctf-2', [
        candidate({ accounts: ['example'] }),
      ]),
    ).toBeNull();
  });

  it('prefers the App installed on the owner, whatever the order', () => {
    const elsewhere = candidate({ id: ID, accounts: ['someone-else'] });
    const installed = candidate({ id: OTHER_ID, accounts: ['Example'], createdAt: TS });
    for (const list of [
      [elsewhere, installed],
      [installed, elsewhere],
    ]) {
      expect(selectGitHostConnection('https://github.com/example/cctf-2', list)).toEqual({
        connection: installed,
        repository: { owner: 'example', name: 'cctf-2' },
      });
    }
  });

  it('uses the environment App as a fallback', () => {
    const stored = candidate({ id: OTHER_ID, accounts: ['example'] });
    const environment = candidate({
      id: ENVIRONMENT_GIT_HOST_CONNECTION_ID,
      source: 'environment',
      accounts: ['example', 'legacy'],
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const pick = (url: string) => selectGitHostConnection(url, [environment, stored])?.connection;
    expect(pick('https://github.com/example/cctf-2')).toBe(stored);
    expect(pick('https://github.com/legacy/tool')).toBe(environment);
  });

  it('breaks ties by age, then by id', () => {
    const older = candidate({ id: OTHER_ID, accounts: ['example'], createdAt: TS });
    const newer = candidate({
      id: ID,
      accounts: ['example'],
      createdAt: '2026-12-12T22:00:00.000Z',
    });
    expect(
      selectGitHostConnection('https://github.com/example/x', [newer, older])?.connection,
    ).toBe(older);
    const twin = candidate({ id: OTHER_ID, accounts: ['example'] });
    const first = candidate({ id: ID, accounts: ['example'] });
    expect(selectGitHostConnection('https://github.com/example/x', [twin, first])?.connection).toBe(
      first,
    );
  });

  it('still chooses an App installed nowhere when it is the host only one', () => {
    const lonely = candidate({ accounts: [] });
    expect(selectGitHostConnection('https://github.com/example/x', [lonely])?.connection).toBe(
      lonely,
    );
  });

  it('lets a GitLab connection serve whatever its user reaches on its host', () => {
    const lab = candidate({ kind: 'gitlab', webHost: 'gitlab.example.com', accounts: null });
    expect(
      selectGitHostConnection('https://gitlab.example.com/group/sub/project', [
        candidate({ accounts: ['group'] }),
        lab,
      ]),
    ).toEqual({ connection: lab, repository: { owner: 'group/sub', name: 'project' } });
  });
});

describe('compatibility of the bodies this change extends', () => {
  it('reads a user of an older server as not an admin', () => {
    const me = MeSchema.parse({ id: ID, email: 'admin@example.com' });
    expect(me).toEqual({ id: ID, email: 'admin@example.com' });
    expect(me.admin === true).toBe(false);
    expect(MeSchema.parse({ id: ID, email: 'admin@example.com', admin: true }).admin).toBe(true);
  });

  it('reads a project of an older server without a git host, and a newer one with it', () => {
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
    expect(ProjectSchema.parse(project).gitHost).toBeUndefined();
    const served = {
      ...project,
      gitHost: {
        connectionId: OTHER_ID,
        kind: 'gitlab',
        displayName: 'gitlab.example.com',
        status: 'connected',
      },
    };
    expect(ProjectSchema.parse(served).gitHost).toEqual(served.gitHost);
    expect(ProjectSchema.parse({ ...project, gitHost: null }).gitHost).toBeNull();
  });
});
