import {
  defaultGitHubAppName,
  ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
  gitHubApiUrl,
  gitHubAppInstallUrl,
  GITHUB_COM_BASE_URL,
  GITLAB_COM_BASE_URL,
  GITLAB_EXTERNAL_BOT_OAUTH_SCOPES,
  GITLAB_OAUTH_CALLBACK_PATH,
  GITLAB_OAUTH_SCOPES,
  gitLabApiUrl,
  repositoryHostOf,
  SOURCE_CONTROL_CAPABILITIES,
  SOURCE_CONTROL_PROVIDER_PROFILES,
  SourceControlConnectionListSchema,
  SourceControlConnectionSchema,
  SourceControlOptionsSchema,
  type SourceControlConnection,
  type SourceControlOptions,
} from '@app/protocol';
import type { FixtureSample } from '../contracts.ts';
import { FIXTURE_NOW, fixtureId, fixtureTime } from '../shared/ids.ts';

/*
 * Source control samples (docs/protocol.md, "Source control"): the page's
 * options and five connections covering each status, both providers and
 * the environment's App. Built through the protocol schemas.
 */

/** Public origin of the sample server (never a real host). */
export const SOURCE_CONTROL_ORIGIN = 'https://app.example.com';

/** A GitHub Enterprise Server of the samples. */
export const GHE_BASE_URL = 'https://ghe.example.com';

/** A self-managed GitLab of the samples. */
export const GITLAB_SELF_MANAGED_BASE_URL = 'https://gitlab.example.com';

/** A flow state the mock answers (43 base64url characters). */
export const SOURCE_CONTROL_STATE = 'Q2hhbmdlIG1lOiAzMiByYW5kb20gYnl0ZXMgaGVyZSE';

/** A PKCE challenge the mock puts in GitLab authorization URLs. */
export const SOURCE_CONTROL_CODE_CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

/** Id of the connected GitHub App. */
export const GITHUB_APP_ID = fixtureId(70, 1);

/** Id of the GitHub App waiting for an installation. */
export const GITHUB_PENDING_ID = fixtureId(70, 2);

/** Id of the connected self-managed GitLab. */
export const GITLAB_CONNECTED_ID = fixtureId(70, 3);

/** Id of the gitlab.com application waiting for an authorization. */
export const GITLAB_PENDING_ID = fixtureId(70, 4);

/**
 * Builds the options of the page.
 *
 * @param overrides - Fields to change (no encryption key, plain http).
 * @returns The options, valid for {@link SourceControlOptionsSchema}.
 */
export function sourceControlOptions(
  overrides: { encryptionAvailable?: boolean; webhooks?: boolean } = {},
): SourceControlOptions {
  return SourceControlOptionsSchema.parse({
    publicOrigin: SOURCE_CONTROL_ORIGIN,
    encryptionAvailable: overrides.encryptionAvailable ?? true,
    providers: Object.entries(SOURCE_CONTROL_PROVIDER_PROFILES).map(([provider, profile]) => ({
      provider,
      label: profile.label,
      vcs: profile.vcs,
      capabilities: [...profile.capabilities],
      defaultBaseUrl: profile.defaultBaseUrl,
      connectMethod: profile.connectMethod,
    })),
    github: { webhooks: overrides.webhooks ?? true },
    gitlab: {
      redirectUri: `${SOURCE_CONTROL_ORIGIN}${GITLAB_OAUTH_CALLBACK_PATH}`,
      scopes: [...GITLAB_OAUTH_SCOPES],
      externalBotScopes: [...GITLAB_EXTERNAL_BOT_OAUTH_SCOPES],
    },
  });
}

/** The connected GitHub App's name, generated as the server would. */
const appName = defaultGitHubAppName('k3v9q2xa');

/** Its slug. */
const appSlug = appName.toLowerCase();

/** The environment's App: GitHub did not answer its last check, and it has no webhook secret. */
const environmentApp = SourceControlConnectionSchema.parse({
  id: ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
  provider: 'github',
  vcs: 'git',
  capabilities: SOURCE_CONTROL_CAPABILITIES.filter((capability) => capability !== 'webhooks'),
  limitations: [{ capability: 'webhooks', reason: 'webhook_secret_missing', message: null }],
  source: 'environment',
  displayName: 'The environment’s GitHub App',
  baseUrl: GITHUB_COM_BASE_URL,
  repositoryHost: 'github.com',
  apiUrl: gitHubApiUrl(GITHUB_COM_BASE_URL),
  status: 'error',
  statusReason: 'host_unavailable',
  statusMessage: 'GitHub answered 503 Service Unavailable.',
  details: {
    provider: 'github',
    appId: 'Iv23liExample',
    slug: null,
    name: null,
    owner: null,
    htmlUrl: null,
    installUrl: null,
    installations: [
      {
        id: '4100',
        account: { login: 'cctf-team', type: 'organization' },
        repositorySelection: 'selected',
        suspended: false,
        manageUrl: 'https://github.com/organizations/cctf-team/settings/installations/4100',
      },
    ],
  },
  createdAt: fixtureTime(0),
  updatedAt: fixtureTime(100),
  checkedAt: fixtureTime(100),
});

/** A GitHub App connected from the page, installed on two accounts. */
const gitHubApp = SourceControlConnectionSchema.parse({
  id: GITHUB_APP_ID,
  provider: 'github',
  vcs: 'git',
  capabilities: [...SOURCE_CONTROL_CAPABILITIES],
  limitations: [],
  source: 'settings',
  displayName: appName,
  baseUrl: GITHUB_COM_BASE_URL,
  repositoryHost: 'github.com',
  apiUrl: gitHubApiUrl(GITHUB_COM_BASE_URL),
  status: 'connected',
  statusReason: null,
  statusMessage: null,
  details: {
    provider: 'github',
    appId: '123456',
    slug: appSlug,
    name: appName,
    owner: 'cctf-team',
    htmlUrl: `https://github.com/apps/${appSlug}`,
    installUrl: gitHubAppInstallUrl(`https://github.com/apps/${appSlug}`),
    installations: [
      {
        id: '4242',
        account: { login: 'cctf-team', type: 'organization' },
        repositorySelection: 'selected',
        suspended: false,
        manageUrl: 'https://github.com/organizations/cctf-team/settings/installations/4242',
      },
      {
        id: '4243',
        account: { login: 'you-example', type: 'user' },
        repositorySelection: 'all',
        suspended: false,
        manageUrl: 'https://github.com/settings/installations/4243',
      },
    ],
  },
  createdAt: fixtureTime(10),
  updatedAt: fixtureTime(110),
  checkedAt: fixtureTime(110),
});

/** A self-managed GitLab, connected, whose workers cannot push. */
const gitLabSelfManaged = SourceControlConnectionSchema.parse({
  id: GITLAB_CONNECTED_ID,
  provider: 'gitlab',
  vcs: 'git',
  capabilities: ['repository_fetch', 'branches', 'change_requests', 'checks', 'reviews'],
  limitations: [{ capability: 'repository_push', reason: 'push_not_confined', message: null }],
  source: 'settings',
  displayName: 'gitlab.example.com',
  baseUrl: GITLAB_SELF_MANAGED_BASE_URL,
  repositoryHost: repositoryHostOf(GITLAB_SELF_MANAGED_BASE_URL),
  apiUrl: gitLabApiUrl(GITLAB_SELF_MANAGED_BASE_URL),
  status: 'connected',
  statusReason: null,
  statusMessage: null,
  details: {
    provider: 'gitlab',
    applicationId: '8f2c0b1e4d5a6f7e8d9c0b1a2f3e4d5c6b7a8f9e0d1c2b3a4f5e6d7c8b9a0f1e',
    scopes: ['api'],
    user: {
      id: '42',
      username: 'you',
      name: 'You',
      webUrl: `${GITLAB_SELF_MANAGED_BASE_URL}/you`,
    },
    authorizedAt: fixtureTime(30),
    version: '17.9.2-ee',
    pushThroughExternalBots: false,
    pushConfinement: null,
  },
  createdAt: fixtureTime(30),
  updatedAt: fixtureTime(115),
  checkedAt: fixtureTime(115),
});

/** A gitlab.com application registered, not authorized yet. */
const gitLabPending = SourceControlConnectionSchema.parse({
  id: GITLAB_PENDING_ID,
  provider: 'gitlab',
  vcs: 'git',
  capabilities: [],
  limitations: [],
  source: 'settings',
  displayName: 'gitlab.com',
  baseUrl: GITLAB_COM_BASE_URL,
  repositoryHost: 'gitlab.com',
  apiUrl: gitLabApiUrl(GITLAB_COM_BASE_URL),
  status: 'action_required',
  statusReason: 'authorization_required',
  statusMessage: null,
  details: {
    provider: 'gitlab',
    applicationId: 'b4c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1',
    scopes: [],
    user: null,
    authorizedAt: null,
    version: null,
    pushThroughExternalBots: false,
    pushConfinement: null,
  },
  createdAt: fixtureTime(60),
  updatedAt: fixtureTime(60),
  checkedAt: null,
});

/** A GitHub App on an Enterprise Server, created and not installed yet. */
const gitHubPending = SourceControlConnectionSchema.parse({
  id: GITHUB_PENDING_ID,
  provider: 'github',
  vcs: 'git',
  capabilities: [...SOURCE_CONTROL_CAPABILITIES],
  limitations: [],
  source: 'settings',
  displayName: 'cctf-ci',
  baseUrl: GHE_BASE_URL,
  repositoryHost: repositoryHostOf(GHE_BASE_URL),
  apiUrl: gitHubApiUrl(GHE_BASE_URL),
  status: 'action_required',
  statusReason: 'install_required',
  statusMessage: null,
  details: {
    provider: 'github',
    appId: '77',
    slug: 'cctf-ci',
    name: 'cctf-ci',
    owner: 'you',
    htmlUrl: `${GHE_BASE_URL}/github-apps/cctf-ci`,
    installUrl: gitHubAppInstallUrl(`${GHE_BASE_URL}/github-apps/cctf-ci`),
    installations: [],
  },
  createdAt: fixtureTime(118),
  updatedAt: FIXTURE_NOW,
  checkedAt: FIXTURE_NOW,
});

/** Every sample connection, oldest first (as the server lists them). */
export const sourceControlConnections: SourceControlConnection[] = [
  environmentApp,
  gitHubApp,
  gitLabSelfManaged,
  gitLabPending,
  gitHubPending,
];

/** The samples checked by the fixture test. */
export const sourceControlSamples: FixtureSample[] = [
  {
    name: 'source control options',
    schema: SourceControlOptionsSchema,
    value: sourceControlOptions(),
  },
  {
    name: 'source control connections',
    schema: SourceControlConnectionListSchema,
    value: sourceControlConnections,
  },
];
