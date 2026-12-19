import { z } from 'zod';
import { HttpsUrlSchema, IdSchema, MIN_SECRET_LENGTH, TimestampSchema } from './common.js';
import { APP_DISPLAY_NAME } from './naming.js';

/*
 * Source control: the services that hold a project's repository (GitHub,
 * GitLab), connected at the instance level by an admin.
 *
 * A **provider** is a kind of service. A **connection** is one account of a
 * provider the server works with: a GitHub App, a GitLab user. Every
 * connection says which version control system it serves (`vcs`, `git`
 * today) and which **capabilities** it offers (sandbox credentials, change
 * requests, checks, reviews, webhooks, branches), so a client works from
 * what a connection declares rather than from its provider's name, and a
 * later provider (another host, another VCS) parses on today's clients.
 *
 * - GitHub: the App Manifest flow. The server describes an App (its URLs,
 *   permissions and events), the browser posts that manifest to GitHub, the
 *   admin creates the App there, GitHub sends the browser back with a
 *   one-hour code, and the server exchanges it for the App's id and secrets.
 *   The admin then installs the App on accounts and repositories.
 * - GitLab: an OAuth application the admin creates on GitLab (gitlab.com or
 *   a self-managed instance) and registers here, then the OAuth
 *   authorization code flow with PKCE.
 *
 * Secrets (a GitHub App's private key, client secret and webhook secret; a
 * GitLab application secret, access and refresh tokens) are sealed at rest
 * like project environment values and never leave the server: no response
 * schema of this module has a field for one. The GitHub App configured with
 * `ORCH_GITHUB_*` variables stays supported and is listed as a read-only
 * connection. See docs/protocol.md, "Source control".
 */

/**
 * Turns `undefined` into `null`, for optional nullable request fields.
 *
 * @param value - Parsed value.
 * @returns The value, or null.
 */
const orNull = <T>(value: T | null | undefined): T | null => value ?? null;

/**
 * Tells whether a string has a control character or a space.
 *
 * @param value - Text to check.
 * @returns True when every character is printable and not a space.
 */
function isPrintableToken(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  return true;
}

/*
 * Providers, version control systems and capabilities.
 */

/**
 * Pattern of a provider, VCS, capability or status reason name in a
 * response: lowercase, known to this client or not.
 */
export const SOURCE_CONTROL_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,49}$/;

/**
 * Schema of such a name in a response. Lenient on purpose: a newer server's
 * provider, VCS or capability parses, and a client treats what it does not
 * know as absent (no button, no feature), never as an error.
 */
export const SourceControlNameSchema = z
  .string()
  .regex(SOURCE_CONTROL_NAME_PATTERN, 'Invalid source control name');

/** Providers this protocol version knows. */
export const SOURCE_CONTROL_PROVIDERS = ['github', 'gitlab'] as const;

/** Schema of a known provider, for requests and for code that acts on one. */
export const SourceControlProviderSchema = z.enum(SOURCE_CONTROL_PROVIDERS);

/** A provider this protocol version knows, see {@link SOURCE_CONTROL_PROVIDERS}. */
export type SourceControlProviderKind = z.infer<typeof SourceControlProviderSchema>;

/**
 * Tells whether a provider name is one this protocol version knows.
 *
 * @param name - A provider name, from a response.
 * @returns True for {@link SOURCE_CONTROL_PROVIDERS}.
 */
export function isKnownSourceControlProvider(name: string): name is SourceControlProviderKind {
  return (SOURCE_CONTROL_PROVIDERS as readonly string[]).includes(name);
}

/**
 * Version control systems this protocol version knows. `git` alone today:
 * explicit on every connection instead of assumed, so a provider of another
 * VCS is a new value, not a new protocol.
 */
export const VERSION_CONTROL_SYSTEMS = ['git'] as const;

/** Schema of a known version control system. */
export const VersionControlSystemSchema = z.enum(VERSION_CONTROL_SYSTEMS);

/** A version control system, see {@link VERSION_CONTROL_SYSTEMS}. */
export type VersionControlSystem = z.infer<typeof VersionControlSystemSchema>;

/**
 * What a connection can do for the product.
 *
 * @remarks
 * - `repository_fetch`: short-lived credentials that read one repository,
 *   for sandboxes (clone, fetch), and nothing else: the provider itself
 *   confines them to that repository.
 * - `repository_push`: the same, to write it (push). Declared only when the
 *   provider confines a write credential to the one repository for reads
 *   too, and the server verified how when it checked the connection: a
 *   credential that could also clone the instance's other repositories is
 *   never issued. A GitLab connection declares it only under a
 *   {@link GITLAB_PUSH_CONFINEMENTS} confinement.
 * - `branches`: read the branches of a repository.
 * - `change_requests`: open and follow change requests (GitHub's pull
 *   requests, GitLab's merge requests): state, commits, mergeability.
 * - `checks`: CI results of a change request's head commit.
 * - `reviews`: reviews, approvals and review comments of a change request.
 * - `webhooks`: the provider notifies the server of changes; without it the
 *   server polls.
 *
 * A connection declares the ones it offers now: those of its provider
 * ({@link SOURCE_CONTROL_PROVIDER_PROFILES}) that its configuration allows
 * (no `webhooks` for a GitHub App without a webhook secret). Each one of its
 * provider's that it does not declare is a limitation, with its reason
 * ({@link SourceControlLimitationSchema}).
 */
export const SOURCE_CONTROL_CAPABILITIES = [
  'repository_fetch',
  'repository_push',
  'branches',
  'change_requests',
  'checks',
  'reviews',
  'webhooks',
] as const;

/** Schema of a known capability. */
export const SourceControlCapabilitySchema = z.enum(SOURCE_CONTROL_CAPABILITIES);

/** A capability, see {@link SOURCE_CONTROL_CAPABILITIES}. */
export type SourceControlCapability = z.infer<typeof SourceControlCapabilitySchema>;

/**
 * Tells whether a connection declares a capability.
 *
 * @param connection - Anything with the `capabilities` a connection declares.
 * @param capability - The capability.
 * @returns True when it is declared.
 */
export function hasSourceControlCapability(
  connection: { capabilities: readonly string[] },
  capability: SourceControlCapability,
): boolean {
  return connection.capabilities.includes(capability);
}

/**
 * How long a provider's refusal of a push credential for one repository
 * holds, in milliseconds: until then, push requests for that repository get
 * read access without asking the provider again ({@link isPushRefusalActive}).
 */
export const REPOSITORY_PUSH_REFUSAL_RETRY_MS = 60 * 60 * 1000;

/**
 * Failures of a push credential's issuance (`GitHostError.kind`) that
 * establish that the repository cannot get write credentials through this
 * connection: `forbidden` (no Maintainer role, no permission on contents,
 * a tier without project access tokens) and `not_found` (a feature the
 * provider hides with a 404). Recorded for the repository
 * ({@link isPushRefusalActive}).
 */
export const REPOSITORY_PUSH_REFUSAL_KINDS = ['forbidden', 'not_found'] as const;

/**
 * Failures of a push credential's issuance that concern that one request,
 * not the repository: `validation` (GitLab's 400 when a trial namespace
 * already holds its one project access token, a name or an expiry it
 * declines). Answered with read access, never recorded: another worker,
 * or the one holding the token, may still get or rotate a write credential.
 */
export const REQUEST_PUSH_FAILURE_KINDS = ['validation'] as const;

/**
 * What a failure to issue a push credential means.
 *
 * @remarks
 * - `repository`: the repository cannot get write credentials through this
 *   connection ({@link REPOSITORY_PUSH_REFUSAL_KINDS}). The request is
 *   answered with read access, and the refusal is recorded for the
 *   repository.
 * - `request`: this request was declined ({@link REQUEST_PUSH_FAILURE_KINDS}).
 *   The request is answered with read access, and nothing is recorded.
 * - null: not a refusal (`unauthorized`, `rate_limited`, `server`,
 *   `transport`, `timeout`, an unknown kind). The failure is answered as it
 *   is, with no fallback: an outage never silently downgrades access.
 */
export type PushCredentialFailureScope = 'repository' | 'request';

/**
 * Tells what a failure to issue a push credential means.
 *
 * @param kind - The failure's kind (`GitHostError.kind`).
 * @returns Its scope, or null when it is not a refusal.
 */
export function pushCredentialFailureScope(kind: string): PushCredentialFailureScope | null {
  if ((REPOSITORY_PUSH_REFUSAL_KINDS as readonly string[]).includes(kind)) return 'repository';
  return (REQUEST_PUSH_FAILURE_KINDS as readonly string[]).includes(kind) ? 'request' : null;
}

/**
 * Tells whether a recorded refusal of push credentials for a repository
 * still holds.
 *
 * @param refusedAt - When the provider last refused (ISO 8601), or null.
 * @param now - Current time, in milliseconds since the epoch.
 * @returns True within {@link REPOSITORY_PUSH_REFUSAL_RETRY_MS} of the refusal.
 */
export function isPushRefusalActive(refusedAt: string | null, now: number): boolean {
  if (refusedAt === null) return false;
  const at = Date.parse(refusedAt);
  return !Number.isNaN(at) && now - at < REPOSITORY_PUSH_REFUSAL_RETRY_MS;
}

/**
 * What the server learned about a sandbox token when its revocation was
 * answered 404: the provider says "not found" both for a missing token and
 * for a project the connection's user can no longer see (GitLab answers
 * `404 Project Not Found` before it looks the token up), and only the first
 * means the token is gone.
 *
 * @remarks
 * - `absent`: the project answers (`GET /projects/:id`), and the token
 *   lookup (`GET /projects/:id/access_tokens/:token_id`, or
 *   `…/deploy_tokens/:token_id`) answers 404: the token does not exist.
 * - `inactive`: the lookup shows the token revoked or expired.
 * - `active`: the lookup shows the token still valid.
 * - `unknown`: the project itself does not answer, or the lookup failed:
 *   nothing is known about the token.
 */
export type SandboxTokenLookup = 'absent' | 'inactive' | 'active' | 'unknown';

/**
 * Tells whether the revocation of a sandbox token is settled: the token can
 * no longer be used.
 *
 * @remarks
 * Settled when the provider confirmed the revocation (2xx), when a 404 was
 * confirmed by a lookup that found the token absent or inactive, or when
 * the token's own provider expiry (GitLab's `expires_at` date) has passed.
 * Anything else, an ambiguous 404 included, stays pending: the job retries,
 * and a removed connection keeps its authorization for it ("Removing a
 * connection").
 *
 * @param input - `deleteStatus`: HTTP status of the revocation's answer,
 *   or null when none came; `lookup`: what a lookup found after a 404, or
 *   null when none was made; `providerExpiresAt`: when the provider stops
 *   accepting the token (ISO 8601); `now`: current time, in milliseconds
 *   since the epoch.
 * @returns `settled` or `pending`.
 */
export function sandboxTokenRevocationState(input: {
  deleteStatus: number | null;
  lookup: SandboxTokenLookup | null;
  providerExpiresAt: string;
  now: number;
}): 'settled' | 'pending' {
  const expiry = Date.parse(input.providerExpiresAt);
  if (!Number.isNaN(expiry) && input.now >= expiry) return 'settled';
  if (input.deleteStatus !== null && input.deleteStatus >= 200 && input.deleteStatus < 300) {
    return 'settled';
  }
  if (input.deleteStatus === 404 && (input.lookup === 'absent' || input.lookup === 'inactive')) {
    return 'settled';
  }
  return 'pending';
}

/**
 * Caps the repository access a git credential may carry by what the
 * connection that serves the repository declares, and by what the provider
 * refused for that repository.
 *
 * @remarks
 * The server applies it after `decideGitCredential`. `write` needs
 * `repository_push` and no active refusal for the repository
 * ({@link isPushRefusalActive}); otherwise it falls back to `read`, so a
 * worker that cannot push still clones and fetches (its runner asks `push`
 * for every git operation), and its push is then refused by the provider.
 * `read` needs `repository_fetch`. Null: no credential (`not_configured`;
 * git goes on without one).
 *
 * The same fallback applies within one request: when the provider refuses
 * the push credential ({@link pushCredentialFailureScope}), the server
 * answers that request with a read credential instead of an error, and
 * records the refusal for the repository only when its scope is
 * `repository`.
 *
 * @param access - The access `decideGitCredential` allowed.
 * @param connection - The declared capabilities of the connection.
 * @param repository - `pushRefused`: an active refusal of push
 *   credentials for this repository; default false.
 * @returns The access to issue, or null.
 */
export function grantableRepositoryAccess(
  access: 'read' | 'write',
  connection: { capabilities: readonly string[] },
  repository: { pushRefused: boolean } = { pushRefused: false },
): 'read' | 'write' | null {
  if (
    access === 'write' &&
    !repository.pushRefused &&
    hasSourceControlCapability(connection, 'repository_push')
  ) {
    return 'write';
  }
  return hasSourceControlCapability(connection, 'repository_fetch') ? 'read' : null;
}

/**
 * How an admin connects a provider: `app_manifest` (the server describes an
 * app, the provider creates it: GitHub), `oauth_application` (the admin
 * registers an OAuth application, then authorizes: GitLab).
 */
export const SOURCE_CONTROL_CONNECT_METHODS = ['app_manifest', 'oauth_application'] as const;

/** How an admin connects a provider, see {@link SOURCE_CONTROL_CONNECT_METHODS}. */
export type SourceControlConnectMethod = (typeof SOURCE_CONTROL_CONNECT_METHODS)[number];

/** What a provider is, before any connection. */
export interface SourceControlProviderProfile {
  /** Name shown to users ("View on GitHub"). */
  label: string;
  /** The version control system its repositories use. */
  vcs: VersionControlSystem;
  /** Every capability a connection of it can offer. */
  capabilities: readonly SourceControlCapability[];
  /** Base URL of its public service. */
  defaultBaseUrl: string;
  /** How an admin connects it. */
  connectMethod: SourceControlConnectMethod;
}

/** Base URL of github.com, the default of a GitHub connection. */
export const GITHUB_COM_BASE_URL = 'https://github.com';

/** REST API of github.com; a GitHub Enterprise Server serves its own under `/api/v3`. */
export const GITHUB_COM_API_URL = 'https://api.github.com';

/** Base URL of gitlab.com, the default of a GitLab connection. */
export const GITLAB_COM_BASE_URL = 'https://gitlab.com';

/**
 * The providers this protocol version knows.
 *
 * @remarks
 * A GitLab connection declares `repository_push` only under a verified
 * confinement ({@link GITLAB_PUSH_CONFINEMENTS}): a project access token is
 * an internal user, which can clone every Internal project of its instance
 * (docs/gitlab.md, "Credentials for sandboxes"). GitLab has no `webhooks`
 * yet: the server polls it.
 */
export const SOURCE_CONTROL_PROVIDER_PROFILES: Readonly<
  Record<SourceControlProviderKind, SourceControlProviderProfile>
> = {
  github: {
    label: 'GitHub',
    vcs: 'git',
    capabilities: SOURCE_CONTROL_CAPABILITIES,
    defaultBaseUrl: GITHUB_COM_BASE_URL,
    connectMethod: 'app_manifest',
  },
  gitlab: {
    label: 'GitLab',
    vcs: 'git',
    capabilities: [
      'repository_fetch',
      'repository_push',
      'branches',
      'change_requests',
      'checks',
      'reviews',
    ],
    defaultBaseUrl: GITLAB_COM_BASE_URL,
    connectMethod: 'oauth_application',
  },
};

/** How a provider names a change request. */
export interface ChangeRequestTerms {
  /** Full name, lowercase: "pull request", "merge request". */
  noun: string;
  /** Short name: "PR", "MR". */
  abbreviation: string;
  /** What comes before the number in a reference: `#95`, `!95`. */
  numberPrefix: string;
}

/**
 * The words of each provider for a change request: GitLab calls it a merge
 * request (`MR !95`). The protocol and the API keep "pull request" for the
 * DTO (`PullRequestDetail`) whatever the provider.
 */
export const CHANGE_REQUEST_TERMS: Readonly<Record<SourceControlProviderKind, ChangeRequestTerms>> =
  {
    github: { noun: 'pull request', abbreviation: 'PR', numberPrefix: '#' },
    gitlab: { noun: 'merge request', abbreviation: 'MR', numberPrefix: '!' },
  };

/** The words for a change request of a provider this client does not know. */
export const GENERIC_CHANGE_REQUEST_TERMS: ChangeRequestTerms = {
  noun: 'change request',
  abbreviation: 'CR',
  numberPrefix: '#',
};

/**
 * Returns the words of a provider for a change request.
 *
 * @param provider - A provider name, known or not.
 * @returns Its terms, or {@link GENERIC_CHANGE_REQUEST_TERMS}.
 */
export function changeRequestTerms(provider: string): ChangeRequestTerms {
  return isKnownSourceControlProvider(provider)
    ? CHANGE_REQUEST_TERMS[provider]
    : GENERIC_CHANGE_REQUEST_TERMS;
}

/*
 * Base URLs.
 */

/** Longest base URL, in characters. */
export const MAX_SOURCE_CONTROL_BASE_URL_LENGTH = 500;

/** Host names a plain `http` base URL may have: the machine itself, for tests and local development. */
const LOOPBACK_HOSTS: readonly string[] = ['localhost', '127.0.0.1', '[::1]'];

/**
 * Normalises the base URL of a source control service: its origin.
 *
 * @remarks
 * A base URL is where the service serves its web pages and repositories:
 * `https://github.com`, a GitHub Enterprise Server (`https://ghe.example.com`)
 * or a GitLab (`https://gitlab.com`, `https://gitlab.example.com`). Only an
 * origin: no path (GitLab under a relative URL root is not supported, so the
 * host of a repository URL alone says which connection serves it), no
 * credentials, query or fragment. `https` with a domain name, or plain
 * `http` to the machine itself (`localhost`, `127.0.0.1`, `[::1]`), which
 * tests and local development use. The host is lowercased and a default
 * port dropped.
 *
 * @param text - URL as typed.
 * @returns The origin, for example `https://gitlab.example.com`, or null when
 *   the text is not a base URL.
 */
export function normalizeSourceControlBaseUrl(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_SOURCE_CONTROL_BASE_URL_LENGTH) return null;
  const url = URL.parse(trimmed);
  if (url === null) return null;
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    return null;
  }
  if (url.pathname !== '/' && url.pathname !== '') return null;
  if (url.protocol === 'http:') {
    return LOOPBACK_HOSTS.includes(url.hostname) ? url.origin : null;
  }
  if (url.protocol !== 'https:') return null;
  return z.regexes.domain.test(url.hostname) ? url.origin : null;
}

/**
 * Schema of a base URL in a request ({@link normalizeSourceControlBaseUrl}).
 * Parses to the normalised origin.
 */
export const SourceControlBaseUrlSchema = z
  .string()
  .max(MAX_SOURCE_CONTROL_BASE_URL_LENGTH)
  .refine(
    (value) => normalizeSourceControlBaseUrl(value) !== null,
    'Expected the https origin of the service, for example https://gitlab.example.com',
  )
  .transform((value) => normalizeSourceControlBaseUrl(value) ?? value);

/**
 * Returns the host of the repository URLs of a base URL: the one part of a
 * repository URL that decides which connection serves it.
 *
 * @param baseUrl - A normalised base URL ({@link normalizeSourceControlBaseUrl}).
 * @returns The host in lowercase, with its port when it is not the default.
 */
export function repositoryHostOf(baseUrl: string): string {
  return new URL(baseUrl).host.toLowerCase();
}

/**
 * Returns the REST API base URL of a GitHub.
 *
 * @param baseUrl - A normalised GitHub base URL.
 * @returns `https://api.github.com` for github.com, else `<baseUrl>/api/v3`
 *   (GitHub Enterprise Server).
 */
export function gitHubApiUrl(baseUrl: string): string {
  return baseUrl === GITHUB_COM_BASE_URL ? GITHUB_COM_API_URL : `${baseUrl}/api/v3`;
}

/**
 * Returns the REST API base URL of a GitLab.
 *
 * @param baseUrl - A normalised GitLab base URL.
 * @returns `<baseUrl>/api/v4`.
 */
export function gitLabApiUrl(baseUrl: string): string {
  return `${baseUrl}/api/v4`;
}

/*
 * Connections.
 */

/**
 * Where a connection comes from.
 *
 * @remarks
 * `settings`: connected from the app by an admin, stored in Postgres.
 * `environment`: the GitHub App of the `ORCH_GITHUB_*` variables; listed
 * read-only, changed by changing the variables.
 */
export const SOURCE_CONTROL_CONNECTION_SOURCES = ['settings', 'environment'] as const;

/** Schema of a connection source. */
export const SourceControlConnectionSourceSchema = z.enum(SOURCE_CONTROL_CONNECTION_SOURCES);

/** Where a connection comes from, see {@link SOURCE_CONTROL_CONNECTION_SOURCES}. */
export type SourceControlConnectionSource = z.infer<typeof SourceControlConnectionSourceSchema>;

/**
 * Id of the connection of the `ORCH_GITHUB_*` variables, which has no row:
 * the same on every server, so a link to it stays valid across restarts.
 */
export const ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID = '00000000-0000-4000-8000-000000000000';

/**
 * States of a connection: a closed set, the same for every provider.
 *
 * @remarks
 * - `connected`: usable; it offers its declared capabilities.
 * - `action_required`: an admin must do something first; `statusReason`
 *   says what (install a GitHub App, authorize a GitLab application).
 * - `error`: the last check failed; `statusReason` says why.
 */
export const SOURCE_CONTROL_CONNECTION_STATUSES = [
  'connected',
  'action_required',
  'error',
] as const;

/** Schema of a connection status. */
export const SourceControlConnectionStatusSchema = z.enum(SOURCE_CONTROL_CONNECTION_STATUSES);

/** State of a connection, see {@link SOURCE_CONTROL_CONNECTION_STATUSES}. */
export type SourceControlConnectionStatus = z.infer<typeof SourceControlConnectionStatusSchema>;

/**
 * Why a connection is not `connected`, for the reasons this protocol
 * version knows (a newer server may send others: show its message).
 *
 * @remarks
 * With `action_required`:
 * - `install_required`: a GitHub App installed nowhere (or no longer).
 * - `install_requested`: an organisation member asked its owners to install
 *   the App; it waits for them.
 * - `authorization_required`: a registered GitLab application nobody
 *   authorized yet.
 *
 * With `error`:
 * - `credentials_rejected`: the provider refuses the stored credentials
 *   (the GitHub App was deleted or its key revoked; the GitLab application
 *   was deleted or its secret renewed). Connect again.
 * - `authorization_revoked`: GitLab refused the refresh token (the user
 *   revoked the authorization, or a refresh was lost). Authorize again.
 * - `key_unavailable`: the server cannot open the stored secrets: no key it
 *   has (`ORCH_ENVIRONMENT_KEY`, `ORCH_ENVIRONMENT_PREVIOUS_KEYS`) is the one
 *   that sealed them. Put that key back, or give it as a former key.
 * - `secret_damaged`: the key that sealed a stored secret does not open it:
 *   the secret is damaged or was moved. No key helps; connect again.
 * - `host_unavailable`: the provider failed or did not answer at the last
 *   check; the next successful check clears it.
 */
export const SOURCE_CONTROL_STATUS_REASONS = [
  'install_required',
  'install_requested',
  'authorization_required',
  'credentials_rejected',
  'authorization_revoked',
  'key_unavailable',
  'secret_damaged',
  'host_unavailable',
] as const;

/** A status reason this protocol version knows, see {@link SOURCE_CONTROL_STATUS_REASONS}. */
export type SourceControlStatusReason = (typeof SOURCE_CONTROL_STATUS_REASONS)[number];

/**
 * Why a connection does not declare a capability its provider can offer,
 * for the reasons this protocol version knows (a newer server may send
 * others: show its message).
 *
 * @remarks
 * - `push_not_confined`: the server could not verify that the provider
 *   confines a write credential to one repository for this connection (a
 *   self-managed GitLab without push through External bots,
 *   {@link gitLabPushConfinement}). Sandboxes of its projects fetch only.
 * - `admin_required`: push through External bots was asked, but the
 *   connected GitLab user is not an administrator, or the authorization
 *   lacks the `admin_mode` scope.
 * - `webhook_secret_missing`: the server holds no webhook secret for the
 *   App (an App of the environment without `ORCH_GITHUB_WEBHOOK_SECRET`, an
 *   App created on a plain `http` origin); the server polls.
 * - `push_refused`: for one repository (`Project.sourceControl`), the
 *   provider refused a push credential within
 *   {@link REPOSITORY_PUSH_REFUSAL_RETRY_MS} (a gitlab.com Free namespace,
 *   which has no project access tokens; a user who is not a Maintainer; an
 *   App without write access to contents). Its workers fetch only.
 */
export const SOURCE_CONTROL_LIMITATION_REASONS = [
  'push_not_confined',
  'admin_required',
  'webhook_secret_missing',
  'push_refused',
] as const;

/** A limitation reason this protocol version knows, see {@link SOURCE_CONTROL_LIMITATION_REASONS}. */
export type SourceControlLimitationReason = (typeof SOURCE_CONTROL_LIMITATION_REASONS)[number];

/**
 * Schema of a limitation of a connection: a capability its provider can
 * offer ({@link SOURCE_CONTROL_PROVIDER_PROFILES}) that it does not
 * declare, and why. What a client shows next to the connection, and next to
 * a project it serves ("Workers cannot push to this GitLab").
 */
export const SourceControlLimitationSchema = z.strictObject({
  capability: SourceControlNameSchema,
  /** Why ({@link SOURCE_CONTROL_LIMITATION_REASONS}). */
  reason: SourceControlNameSchema,
  /** Details for the admin, redacted; null when none. */
  message: z.string().max(500).nullable(),
});

/** A limitation of a connection, see {@link SourceControlLimitationSchema}. */
export type SourceControlLimitation = z.infer<typeof SourceControlLimitationSchema>;

/** Longest display name of a connection, in characters. */
export const MAX_SOURCE_CONTROL_DISPLAY_NAME_LENGTH = 100;

/** Longest status message of a connection, in characters. */
export const MAX_SOURCE_CONTROL_STATUS_MESSAGE_LENGTH = 500;

/** Most connections stored on a server (the environment's one is not counted). */
export const MAX_SOURCE_CONTROL_CONNECTIONS = 20;

/** Most installations of one GitHub App a connection lists. */
export const MAX_GITHUB_INSTALLATIONS = 100;

/** Schema of a connection's display name in a request. */
export const SourceControlDisplayNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_SOURCE_CONTROL_DISPLAY_NAME_LENGTH);

/** Schema of a numeric identifier of the provider (an installation, a user), as text. */
const ProviderNumericIdSchema = z.string().regex(/^\d{1,20}$/, 'Expected a numeric id');

/**
 * Schema of one installation of a GitHub App: an account (user or
 * organisation) that installed it, and which of its repositories it reaches.
 */
export const GitHubInstallationSchema = z.strictObject({
  /** Installation id on GitHub. */
  id: ProviderNumericIdSchema,
  /** The account that installed the App. */
  account: z.strictObject({
    /** Login of the user or organisation. */
    login: z.string().min(1).max(100),
    type: z.enum(['user', 'organization']),
  }),
  /** `all` repositories of the account, or the `selected` ones. */
  repositorySelection: z.enum(['all', 'selected']),
  /** True while the account suspended it: no token is issued. */
  suspended: z.boolean(),
  /** Page where the account changes the installation on GitHub, or null. */
  manageUrl: HttpsUrlSchema.nullable(),
});

/** One installation of a GitHub App. */
export type GitHubInstallation = z.infer<typeof GitHubInstallationSchema>;

/** Schema of what a GitHub connection is and reaches (`details` of a `github` connection); no secret. */
export const GitHubConnectionDetailsSchema = z.strictObject({
  provider: z.literal('github'),
  /** The App's id (or client id, for an App of the environment). */
  appId: z.string().min(1).max(100),
  /** The App's slug, in its URLs (`/apps/<slug>`); null when unknown. */
  slug: z.string().min(1).max(100).nullable(),
  /** The App's name on GitHub; null when unknown. */
  name: z.string().min(1).max(100).nullable(),
  /** Login of the account that owns the App; null when unknown. */
  owner: z.string().min(1).max(100).nullable(),
  /** The App's page on GitHub, or null. */
  htmlUrl: HttpsUrlSchema.nullable(),
  /** Where an account installs the App ({@link gitHubAppInstallUrl}), or null. */
  installUrl: HttpsUrlSchema.nullable(),
  /** Where the App is installed. */
  installations: z.array(GitHubInstallationSchema).max(MAX_GITHUB_INSTALLATIONS),
});

/** What a GitHub connection is and reaches. */
export type GitHubConnectionDetails = z.infer<typeof GitHubConnectionDetailsSchema>;

/** Schema of the GitLab user a connection acts as. */
export const GitLabUserSchema = z.strictObject({
  /** User id on GitLab. */
  id: ProviderNumericIdSchema,
  username: z.string().min(1).max(255),
  /** Full name; empty when the user has none. */
  name: z.string().max(255),
  /** The user's page, or null. */
  webUrl: HttpsUrlSchema.nullable(),
});

/** The GitLab user a connection acts as. */
export type GitLabUser = z.infer<typeof GitLabUserSchema>;

/** Schema of what a GitLab connection is and reaches (`details` of a `gitlab` connection); no secret. */
export const GitLabConnectionDetailsSchema = z.strictObject({
  provider: z.literal('gitlab'),
  /** The OAuth application's id (public: GitLab shows it in authorization URLs). */
  applicationId: z.string().min(1).max(255),
  /** Scopes the authorization granted; empty before authorization. */
  scopes: z.array(z.string().min(1).max(100)).max(50),
  /** The user who authorized, whose projects the connection reaches; null before authorization. */
  user: GitLabUserSchema.nullable(),
  /** When the user authorized, or null. */
  authorizedAt: TimestampSchema.nullable(),
  /** GitLab's version (`GET /version`) at the last check, for example `17.9.2-ee`; null when unknown. */
  version: z.string().min(1).max(50).nullable(),
  /** True when the admin asked for push through External bots at registration. */
  pushThroughExternalBots: z.boolean(),
  /**
   * How GitLab confines the connection's push credentials to one project
   * ({@link GITLAB_PUSH_CONFINEMENTS}), as verified at the last check; null:
   * none, and the connection does not declare `repository_push`.
   */
  pushConfinement: z.enum(['no_internal_visibility', 'external_bot']).nullable(),
});

/** What a GitLab connection is and reaches. */
export type GitLabConnectionDetails = z.infer<typeof GitLabConnectionDetailsSchema>;

/**
 * Schema of the details of a provider this protocol version does not know:
 * only its name is read; whatever else a newer server sends is dropped,
 * never shown.
 */
export const OtherConnectionDetailsSchema = z.object({
  provider: SourceControlNameSchema.refine(
    (name) => !isKnownSourceControlProvider(name),
    'A known provider has its own details',
  ),
});

/**
 * Schema of the provider-specific part of a connection: strict for the
 * providers this version knows, the name alone for the others.
 */
export const SourceControlConnectionDetailsSchema = z.union([
  GitHubConnectionDetailsSchema,
  GitLabConnectionDetailsSchema,
  OtherConnectionDetailsSchema,
]);

/** The provider-specific part of a connection. */
export type SourceControlConnectionDetails = z.infer<typeof SourceControlConnectionDetailsSchema>;

/**
 * Schema of a source control connection as the API returns it:
 * `GET /api/source-control/connections` and
 * `GET /api/source-control/connections/:id`.
 *
 * @remarks
 * Generic first: `provider`, `vcs`, `capabilities` and `statusReason` are
 * names a client may not know (a newer server's), so they parse leniently
 * and a client acts only on the values it knows. The provider-specific part
 * is `details`, whose `provider` is the connection's.
 *
 * Strict where it can be: a known provider's details, and the connection
 * itself, refuse any other field (a key, a token), so a server that put a
 * secret there by mistake fails the client's parse instead of showing it.
 * `statusReason` is set exactly when the status is not `connected`.
 */
export const SourceControlConnectionSchema = z
  .strictObject({
    id: IdSchema,
    /** The provider, for example `github` ({@link SOURCE_CONTROL_PROVIDERS}). */
    provider: SourceControlNameSchema,
    /** The version control system of its repositories, `git` today ({@link VERSION_CONTROL_SYSTEMS}). */
    vcs: SourceControlNameSchema,
    /** What it offers now ({@link SOURCE_CONTROL_CAPABILITIES}). */
    capabilities: z.array(SourceControlNameSchema).max(50),
    /** Capabilities of its provider it does not offer, and why. */
    limitations: z.array(SourceControlLimitationSchema).max(50),
    source: SourceControlConnectionSourceSchema,
    displayName: z.string().min(1).max(MAX_SOURCE_CONTROL_DISPLAY_NAME_LENGTH),
    /** Origin of the provider's pages ({@link normalizeSourceControlBaseUrl}). */
    baseUrl: z.string().min(1).max(MAX_SOURCE_CONTROL_BASE_URL_LENGTH),
    /** Host of the repository URLs it serves ({@link repositoryHostOf}). */
    repositoryHost: z.string().min(1).max(MAX_SOURCE_CONTROL_BASE_URL_LENGTH),
    /** API base URL the server calls. */
    apiUrl: z.string().min(1).max(MAX_SOURCE_CONTROL_BASE_URL_LENGTH),
    status: SourceControlConnectionStatusSchema,
    /** Why it is not `connected` ({@link SOURCE_CONTROL_STATUS_REASONS}); null when connected. */
    statusReason: SourceControlNameSchema.nullable(),
    /** The provider's words about the last failure, redacted; null when none. */
    statusMessage: z.string().max(MAX_SOURCE_CONTROL_STATUS_MESSAGE_LENGTH).nullable(),
    details: SourceControlConnectionDetailsSchema,
    createdAt: TimestampSchema,
    updatedAt: TimestampSchema,
    /** When the server last asked the provider about the connection, or null. */
    checkedAt: TimestampSchema.nullable(),
  })
  .refine(
    (connection) => connection.details.provider === connection.provider,
    'The details are those of the connection provider',
  )
  .refine(
    (connection) => (connection.status === 'connected') === (connection.statusReason === null),
    'A connection has a status reason exactly when it is not connected',
  );

/** A source control connection, see {@link SourceControlConnectionSchema}. */
export type SourceControlConnection = z.infer<typeof SourceControlConnectionSchema>;

/**
 * Schema of `GET /api/source-control/connections`: every connection, the
 * environment's one included, oldest first.
 */
export const SourceControlConnectionListSchema = z
  .array(SourceControlConnectionSchema)
  .max(MAX_SOURCE_CONTROL_CONNECTIONS + 1);

/** Response of `GET /api/source-control/connections`. */
export type SourceControlConnectionList = z.infer<typeof SourceControlConnectionListSchema>;

/** Schema of a provider as `GET /api/source-control/options` describes it. */
export const SourceControlProviderInfoSchema = z.object({
  provider: SourceControlNameSchema,
  label: z.string().min(1).max(100),
  vcs: SourceControlNameSchema,
  /** Every capability a connection of it can offer. */
  capabilities: z.array(SourceControlNameSchema).max(50),
  defaultBaseUrl: z.string().min(1).max(MAX_SOURCE_CONTROL_BASE_URL_LENGTH),
  /** How an admin connects it ({@link SOURCE_CONTROL_CONNECT_METHODS}); unknown: the client offers no button. */
  connectMethod: SourceControlNameSchema,
});

/** A provider as the options describe it. */
export type SourceControlProviderInfo = z.infer<typeof SourceControlProviderInfoSchema>;

/**
 * Schema of `GET /api/source-control/options`: what the settings page needs
 * before it starts a connection.
 */
export const SourceControlOptionsSchema = z.object({
  /** Origin the server puts in the URLs it gives providers (`ORCH_PUBLIC_ORIGIN`, or the request's). */
  publicOrigin: z.string().min(1).max(MAX_SOURCE_CONTROL_BASE_URL_LENGTH),
  /** False when the server has no encryption key: no connection can be stored. */
  encryptionAvailable: z.boolean(),
  /** The providers the server can connect ({@link SOURCE_CONTROL_PROVIDER_PROFILES}). */
  providers: z.array(SourceControlProviderInfoSchema).max(20),
  github: z.object({
    /** True when an App created now gets an active webhook ({@link buildGitHubAppManifest}). */
    webhooks: z.boolean(),
  }),
  gitlab: z.object({
    /** The callback URL to enter in a GitLab OAuth application ({@link GITLAB_OAUTH_CALLBACK_PATH}). */
    redirectUri: z.string().min(1).max(MAX_SOURCE_CONTROL_BASE_URL_LENGTH),
    /** The scopes to tick in that application ({@link GITLAB_OAUTH_SCOPES}). */
    scopes: z.array(z.string().min(1)),
    /** The scopes for push through External bots ({@link GITLAB_EXTERNAL_BOT_OAUTH_SCOPES}). */
    externalBotScopes: z.array(z.string().min(1)),
  }),
});

/** Response of `GET /api/source-control/options`. */
export type SourceControlOptions = z.infer<typeof SourceControlOptionsSchema>;

/**
 * Error codes of the source control routes (JSON answers).
 *
 * @remarks
 * - `admin_required`: the account is not an admin (`Me.admin`).
 * - `not_found`: no such connection.
 * - `encryption_key_missing`: the server has no `ORCH_ENVIRONMENT_KEY`, so
 *   it cannot store a connection's secrets; checked before the provider is
 *   asked to create anything.
 * - `already_connected`: a GitLab connection for this base URL exists, or
 *   the base URL is served by a connection of another provider.
 * - `environment_managed`: the connection comes from the environment; change
 *   the `ORCH_GITHUB_*` variables instead.
 * - `wrong_provider`: the route is for another provider's connections.
 * - `limit_reached`: {@link MAX_SOURCE_CONTROL_CONNECTIONS} connections, or
 *   {@link MAX_PENDING_SOURCE_CONTROL_STATES} flows started and not finished.
 * - `rate_limited`: the provider's rate limit.
 * - `host_unavailable`: the provider failed or did not answer.
 * - `internal`: anything else.
 */
export const SOURCE_CONTROL_ERROR_CODES = [
  'admin_required',
  'not_found',
  'encryption_key_missing',
  'already_connected',
  'environment_managed',
  'wrong_provider',
  'limit_reached',
  'rate_limited',
  'host_unavailable',
  'internal',
] as const;

/** Schema of a source control error code. */
export const SourceControlErrorCodeSchema = z.enum(SOURCE_CONTROL_ERROR_CODES);

/** A source control error code, see {@link SOURCE_CONTROL_ERROR_CODES}. */
export type SourceControlErrorCode = z.infer<typeof SourceControlErrorCodeSchema>;

/** HTTP status of each source control error code. */
export const SOURCE_CONTROL_ERROR_HTTP_STATUS: Readonly<Record<SourceControlErrorCode, number>> = {
  admin_required: 403,
  not_found: 404,
  encryption_key_missing: 409,
  already_connected: 409,
  environment_managed: 409,
  wrong_provider: 409,
  limit_reached: 409,
  rate_limited: 429,
  host_unavailable: 502,
  internal: 500,
};

/*
 * Routes. Every route under `/api/source-control` needs an admin's login.
 */

/** Root of the source control routes. */
export const SOURCE_CONTROL_API_PATH = '/api/source-control';

/** Path of the connection list (`GET`). */
export const SOURCE_CONTROL_CONNECTIONS_PATH = `${SOURCE_CONTROL_API_PATH}/connections`;

/** Path of the options of the settings page (`GET`, {@link SourceControlOptionsSchema}). */
export const SOURCE_CONTROL_OPTIONS_PATH = `${SOURCE_CONTROL_API_PATH}/options`;

/**
 * Path of one connection: `GET` reads it, `DELETE` removes it (204).
 *
 * @param connectionId - Connection id.
 * @returns The path, for example `/api/source-control/connections/<id>`.
 * @throws ZodError when the id is not a UUID.
 */
export function sourceControlConnectionPath(connectionId: string): string {
  return `${SOURCE_CONTROL_CONNECTIONS_PATH}/${IdSchema.parse(connectionId)}`;
}

/** Names the provider can enumerate for an instance admin to grant. */
export const SourceControlRepositoryInventorySchema = z.strictObject({
  repositories: z.array(z.string()),
  truncated: z.boolean(),
});

/** Inventory and an indication that the provider's listing limit was reached. */
export type SourceControlRepositoryInventory = z.infer<
  typeof SourceControlRepositoryInventorySchema
>;

/**
 * Returns the admin-only path that lists repositories visible to one connection.
 * @param connectionId - Connection id.
 * @returns The inventory path.
 */
export function sourceControlRepositoriesPath(connectionId: string): string {
  return `${sourceControlConnectionPath(connectionId)}/repositories`;
}

/**
 * Path that asks the provider about a connection now (`POST`): what it
 * reaches, its capabilities and its status. Answers the connection.
 *
 * @param connectionId - Connection id.
 * @returns The path, for example `/api/source-control/connections/<id>/check`.
 * @throws ZodError when the id is not a UUID.
 */
export function sourceControlCheckPath(connectionId: string): string {
  return `${sourceControlConnectionPath(connectionId)}/check`;
}

/**
 * Pattern of the `state` of a connection flow: 256 random bits in base64url
 * (43 characters), single-use, bound to the admin who started the flow.
 */
export const SOURCE_CONTROL_STATE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** Schema of a flow `state` ({@link SOURCE_CONTROL_STATE_PATTERN}). */
export const SourceControlStateSchema = z
  .string()
  .regex(SOURCE_CONTROL_STATE_PATTERN, 'Invalid state');

/** How long the state of a GitHub App creation lives, in milliseconds: GitHub's limit for the whole flow. */
export const GITHUB_MANIFEST_STATE_TTL_MS = 60 * 60 * 1000;

/** How long the state of a GitLab authorization lives, in milliseconds. */
export const GITLAB_AUTHORIZATION_STATE_TTL_MS = 10 * 60 * 1000;

/** Most flows one admin may have started and not finished (states alive). */
export const MAX_PENDING_SOURCE_CONTROL_STATES = 10;

/**
 * Path of the settings page of the web app, where every browser callback
 * ends (`303 See Other`), with a {@link SourceControlRedirectQuerySchema} query.
 */
export const SOURCE_CONTROL_SETTINGS_PAGE_PATH = '/settings/source-control';

/**
 * What a browser callback achieved.
 *
 * @remarks
 * `installed`: GitHub sent the admin back after an installation (or a change
 * of one). `install_requested`: an organisation member asked its owners to
 * install the App; it waits for them. `authorized`: a GitLab connection
 * works.
 */
export const SOURCE_CONTROL_REDIRECT_OUTCOMES = [
  'installed',
  'install_requested',
  'authorized',
] as const;

/** What a browser callback achieved, see {@link SOURCE_CONTROL_REDIRECT_OUTCOMES}. */
export type SourceControlRedirectOutcome = (typeof SOURCE_CONTROL_REDIRECT_OUTCOMES)[number];

/**
 * Why a browser callback failed.
 *
 * @remarks
 * - `admin_required`: no admin login in this browser, or another admin than
 *   the one who started the flow.
 * - `state_invalid`: no state, or one the server never issued.
 * - `state_expired`: the flow took longer than its state lives.
 * - `state_used`: the state was already used (a reload, a replay).
 * - `denied`: the user refused the authorization on GitLab.
 * - `conversion_failed`: GitHub refused to exchange the code (expired, used).
 * - `token_exchange_failed`: GitLab refused to exchange the code (a wrong
 *   application id or secret, or a callback URL the application lacks).
 * - `encryption_key_missing`: the server lost its encryption key meanwhile.
 * - `host_unavailable`: the provider failed or did not answer.
 * - `internal`: anything else.
 */
export const SOURCE_CONTROL_CALLBACK_ERROR_CODES = [
  'admin_required',
  'state_invalid',
  'state_expired',
  'state_used',
  'denied',
  'conversion_failed',
  'token_exchange_failed',
  'encryption_key_missing',
  'host_unavailable',
  'internal',
] as const;

/** Why a browser callback failed, see {@link SOURCE_CONTROL_CALLBACK_ERROR_CODES}. */
export type SourceControlCallbackErrorCode = (typeof SOURCE_CONTROL_CALLBACK_ERROR_CODES)[number];

/**
 * Schema of the query of the settings page after a browser callback.
 *
 * @remarks
 * Lenient: a value this client does not know (a newer server's code) reads
 * as absent, and the page shows the connection without a message.
 */
export const SourceControlRedirectQuerySchema = z.object({
  /** The connection the flow was about, when known. */
  connection: IdSchema.optional().catch(undefined),
  outcome: z.enum(SOURCE_CONTROL_REDIRECT_OUTCOMES).optional().catch(undefined),
  error: z.enum(SOURCE_CONTROL_CALLBACK_ERROR_CODES).optional().catch(undefined),
});

/** Query of the settings page after a browser callback. */
export type SourceControlRedirectQuery = z.infer<typeof SourceControlRedirectQuerySchema>;

/**
 * Builds the address a browser callback sends the browser to.
 *
 * @param query - The connection, and the outcome or the error.
 * @returns A path of the web app, for example
 *   `/settings/source-control?connection=<id>&outcome=installed`.
 */
export function sourceControlSettingsUrl(query: SourceControlRedirectQuery): string {
  const params = new URLSearchParams();
  if (query.connection !== undefined) params.set('connection', query.connection);
  if (query.outcome !== undefined) params.set('outcome', query.outcome);
  if (query.error !== undefined) params.set('error', query.error);
  const search = params.toString();
  return search === ''
    ? SOURCE_CONTROL_SETTINGS_PAGE_PATH
    : `${SOURCE_CONTROL_SETTINGS_PAGE_PATH}?${search}`;
}

/*
 * GitHub: the App Manifest flow.
 */

/**
 * Repository permissions of a GitHub App created from the app: what the
 * server uses (docs/github.md, "Least privilege"), and nothing more.
 *
 * @remarks
 * `contents: write` for sandbox credentials (fetch and push),
 * `pull_requests: write` to open pull requests and read reviews and
 * comments, `issues: write` for issue intake and comments, `checks` and
 * `statuses` to read CI results, `metadata` (GitHub
 * always grants it). Neither `actions` nor `workflows`: nothing asks for
 * them, and a sandbox's token carries `contents` alone, so a worker cannot
 * push a change to `.github/workflows` either way.
 */
export const GITHUB_APP_PERMISSIONS = {
  issues: 'write',
  contents: 'write',
  pull_requests: 'write',
  checks: 'read',
  statuses: 'read',
  metadata: 'read',
} as const;

/**
 * Webhook events of a GitHub App created from the app: the ones that make
 * the pull request sync read again, and `issues` for Task Sync and issue
 * automations (docs/github.md, "Webhook"). Each needs
 * only a permission of {@link GITHUB_APP_PERMISSIONS}. GitHub sends the
 * `installation` and `installation_repositories` events to every App
 * whatever it subscribes to; the server uses them to refresh a connection.
 */
export const GITHUB_APP_EVENTS = [
  'pull_request',
  'pull_request_review',
  'pull_request_review_comment',
  'pull_request_review_thread',
  'check_run',
  'check_suite',
  'status',
  'push',
  'issues',
] as const;

/** Longest GitHub App name GitHub accepts, in characters (names are unique across GitHub). */
export const MAX_GITHUB_APP_NAME_LENGTH = 34;

/** Longest description the server writes in a manifest, in characters. */
export const MAX_GITHUB_APP_DESCRIPTION_LENGTH = 300;

/** Schema of a GitHub App name in a request. */
export const GitHubAppNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_GITHUB_APP_NAME_LENGTH)
  .refine(
    // eslint-disable-next-line no-control-regex -- the point is to find control characters
    (value) => !/[\u0000-\u001f\u007f]/.test(value),
    'Name must not contain control characters',
  );

/** Schema of a GitHub organisation login, as it goes in a URL path. */
export const GitHubOrganizationSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/, 'Invalid organization login');

/**
 * Schema of `POST /api/source-control/github/manifest`: start creating a
 * GitHub App.
 *
 * @remarks
 * `organization`: create the App under that organisation (the admin must
 * be one of its owners on GitHub); null: under the admin's own account.
 * `appName`: the App's name on GitHub ({@link defaultGitHubAppName} when
 * null); the admin can still change it on GitHub's page.
 */
export const StartGitHubAppRequestSchema = z.object({
  baseUrl: SourceControlBaseUrlSchema.default(GITHUB_COM_BASE_URL),
  organization: GitHubOrganizationSchema.nullish().transform(orNull),
  appName: GitHubAppNameSchema.nullish().transform(orNull),
});

/** Body of `POST /api/source-control/github/manifest`. */
export type StartGitHubAppRequest = z.input<typeof StartGitHubAppRequestSchema>;

/**
 * Schema of a GitHub App manifest, as the server writes it.
 *
 * @remarks
 * Exactly the fields of GitHub's manifest the server sets, with the
 * permissions and events of {@link GITHUB_APP_PERMISSIONS} and
 * {@link GITHUB_APP_EVENTS} as literals: a manifest asking for more does not
 * parse. Field names are GitHub's.
 */
export const GitHubAppManifestSchema = z.strictObject({
  name: z.string().min(1).max(MAX_GITHUB_APP_NAME_LENGTH),
  /** Homepage: the server's public origin. */
  url: z.string().min(1),
  description: z.string().max(MAX_GITHUB_APP_DESCRIPTION_LENGTH),
  /** Only the owner account can install it. */
  public: z.literal(false),
  hook_attributes: z
    .strictObject({
      url: z.string().min(1),
      active: z.boolean(),
    })
    .optional(),
  /** Where GitHub sends the browser with the code. */
  redirect_url: z.string().min(1),
  /** Where GitHub sends the browser after an installation. */
  setup_url: z.string().min(1),
  setup_on_update: z.literal(true),
  request_oauth_on_install: z.literal(false),
  default_permissions: z.strictObject({
    issues: z.literal(GITHUB_APP_PERMISSIONS.issues),
    contents: z.literal(GITHUB_APP_PERMISSIONS.contents),
    pull_requests: z.literal(GITHUB_APP_PERMISSIONS.pull_requests),
    checks: z.literal(GITHUB_APP_PERMISSIONS.checks),
    statuses: z.literal(GITHUB_APP_PERMISSIONS.statuses),
    metadata: z.literal(GITHUB_APP_PERMISSIONS.metadata),
  }),
  default_events: z.array(z.enum(GITHUB_APP_EVENTS)).max(GITHUB_APP_EVENTS.length),
});

/** A GitHub App manifest, see {@link GitHubAppManifestSchema}. */
export type GitHubAppManifest = z.infer<typeof GitHubAppManifestSchema>;

/** Path of the start of a GitHub App creation (`POST`, {@link StartGitHubAppRequestSchema}). */
export const GITHUB_APP_MANIFEST_PATH = `${SOURCE_CONTROL_API_PATH}/github/manifest`;

/** Path GitHub sends the browser to with the code of a new App (`GET`, `?code=&state=`). */
export const GITHUB_APP_CALLBACK_PATH = `${SOURCE_CONTROL_API_PATH}/github/callback`;

/**
 * Path GitHub sends the browser to after an installation of a connection's
 * App, or a change of one (the manifest's `setup_url`; `GET`,
 * `?installation_id=&setup_action=`).
 *
 * @param connectionId - Connection id, reserved when the flow started.
 * @returns The path, for example `/api/source-control/github/<id>/setup`.
 * @throws ZodError when the id is not a UUID.
 */
export function gitHubAppSetupPath(connectionId: string): string {
  return `${SOURCE_CONTROL_API_PATH}/github/${IdSchema.parse(connectionId)}/setup`;
}

/** Webhook path of the App of the `ORCH_GITHUB_*` variables, signed with `ORCH_GITHUB_WEBHOOK_SECRET`. */
export const GITHUB_ENVIRONMENT_WEBHOOK_PATH = '/api/webhooks/github';

/**
 * Webhook path of a connection's GitHub App: deliveries are signed with
 * that App's own webhook secret.
 *
 * @param connectionId - Connection id.
 * @returns The path, for example `/api/webhooks/github/<id>`.
 * @throws ZodError when the id is not a UUID.
 */
export function gitHubAppWebhookPath(connectionId: string): string {
  return `${GITHUB_ENVIRONMENT_WEBHOOK_PATH}/${IdSchema.parse(connectionId)}`;
}

/**
 * Returns the default name of a new GitHub App.
 *
 * @remarks
 * GitHub App names are unique across a GitHub, so the server adds a random
 * suffix it chooses.
 *
 * @param suffix - Random lowercase letters and digits, for example 8 of them.
 * @returns `<display name>-<suffix>`, cut to {@link MAX_GITHUB_APP_NAME_LENGTH}.
 */
export function defaultGitHubAppName(suffix: string): string {
  return `${APP_DISPLAY_NAME}-${suffix}`.slice(0, MAX_GITHUB_APP_NAME_LENGTH);
}

/**
 * Builds the manifest of a new GitHub App.
 *
 * @remarks
 * Every URL is on the server's public origin. An included webhook is active
 * only for an `https` origin. When the server omits the webhook it also
 * leaves the event list empty. The private App requests
 * {@link GITHUB_APP_PERMISSIONS} and subscribes only to {@link GITHUB_APP_EVENTS}.
 *
 * @param input - `name`: the App's name; `publicOrigin`: the server's
 *   origin; `connectionId`: the id reserved for the connection, in the setup
 *   and webhook URLs; `includeWebhook`: defaults to true, set false when
 *   GitHub cannot reach the server's origin.
 * @returns The manifest, valid for {@link GitHubAppManifestSchema}.
 * @throws ZodError when the connection id is not a UUID.
 */
export function buildGitHubAppManifest(input: {
  name: string;
  publicOrigin: string;
  connectionId: string;
  includeWebhook?: boolean;
}): GitHubAppManifest {
  const origin = input.publicOrigin.replace(/\/+$/, '');
  const host = URL.parse(origin)?.host ?? origin;
  const includeWebhook = input.includeWebhook ?? true;
  return {
    name: input.name.slice(0, MAX_GITHUB_APP_NAME_LENGTH),
    url: origin,
    description: `Lets ${APP_DISPLAY_NAME} at ${host} clone, push and open pull requests.`.slice(
      0,
      MAX_GITHUB_APP_DESCRIPTION_LENGTH,
    ),
    public: false,
    ...(includeWebhook
      ? {
          hook_attributes: {
            url: `${origin}${gitHubAppWebhookPath(input.connectionId)}`,
            active: origin.startsWith('https:'),
          },
        }
      : {}),
    redirect_url: `${origin}${GITHUB_APP_CALLBACK_PATH}`,
    setup_url: `${origin}${gitHubAppSetupPath(input.connectionId)}`,
    setup_on_update: true,
    request_oauth_on_install: false,
    default_permissions: { ...GITHUB_APP_PERMISSIONS },
    default_events: includeWebhook ? [...GITHUB_APP_EVENTS] : [],
  };
}

/**
 * Returns the page the browser posts a manifest to.
 *
 * @remarks
 * A form `POST` with the manifest's JSON in the field `manifest`; the state
 * goes in the query, as GitHub's documentation shows, and comes back with
 * the code.
 *
 * @param baseUrl - The GitHub's base URL.
 * @param organization - Organisation that will own the App, or null for the
 *   admin's own account.
 * @param state - The flow's state.
 * @returns `<baseUrl>/settings/apps/new?state=…`, or
 *   `<baseUrl>/organizations/<org>/settings/apps/new?state=…`.
 */
export function gitHubAppManifestPostUrl(
  baseUrl: string,
  organization: string | null,
  state: string,
): string {
  const path =
    organization === null
      ? '/settings/apps/new'
      : `/organizations/${encodeURIComponent(organization)}/settings/apps/new`;
  return `${baseUrl}${path}?${new URLSearchParams({ state }).toString()}`;
}

/**
 * Returns the page where an account installs a GitHub App.
 *
 * @param appHtmlUrl - The App's page, as GitHub returns it (`html_url`, for
 *   example `https://github.com/apps/<slug>`).
 * @returns `<appHtmlUrl>/installations/new`.
 */
export function gitHubAppInstallUrl(appHtmlUrl: string): string {
  return `${appHtmlUrl.replace(/\/+$/, '')}/installations/new`;
}

/**
 * Schema of the answer of `POST /api/source-control/github/manifest`: what
 * the browser posts to GitHub.
 */
export const GitHubManifestStartSchema = z.object({
  /** Id reserved for the connection; its row exists once GitHub sent the code back. */
  connectionId: IdSchema,
  /** The form's action ({@link gitHubAppManifestPostUrl}), state included. */
  postUrl: z.string().min(1),
  /** The form's `manifest` field, to send as JSON text. */
  manifest: GitHubAppManifestSchema,
  /** The flow's state, also in `postUrl`. */
  state: SourceControlStateSchema,
  /** When the state expires ({@link GITHUB_MANIFEST_STATE_TTL_MS}). */
  expiresAt: TimestampSchema,
});

/** Answer of `POST /api/source-control/github/manifest`. */
export type GitHubManifestStart = z.infer<typeof GitHubManifestStartSchema>;

/** Schema of the query GitHub sends with the code of a new App. */
export const GitHubAppCallbackQuerySchema = z.object({
  /** The temporary code, valid one hour, exchanged once. */
  code: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/, 'Invalid code'),
  state: SourceControlStateSchema,
});

/** Query GitHub sends with the code of a new App. */
export type GitHubAppCallbackQuery = z.infer<typeof GitHubAppCallbackQuerySchema>;

/**
 * Schema of the query GitHub sends after an installation.
 *
 * @remarks
 * Never trusted: anyone can call the setup URL with any
 * `installation_id`. The server reads the App's installations from GitHub
 * with the App's own credentials instead; the id only says which one to
 * show first.
 */
export const GitHubAppSetupQuerySchema = z.object({
  installation_id: ProviderNumericIdSchema.optional().catch(undefined),
  setup_action: z.string().max(50).optional().catch(undefined),
});

/** Query GitHub sends after an installation. */
export type GitHubAppSetupQuery = z.infer<typeof GitHubAppSetupQuerySchema>;

/*
 * GitLab: an OAuth application, then the authorization code flow with PKCE.
 */

/**
 * Scopes the server asks GitLab for.
 *
 * @remarks
 * `api` alone: opening merge requests, reading pipelines and approvals, and
 * creating the sandboxes' project deploy tokens need it, and it covers
 * reading the user (`GET /user`). The server never uses this token for git,
 * so `read_repository` and `write_repository` are not asked. An application
 * created with more scopes still works: an authorization may ask fewer.
 */
export const GITLAB_OAUTH_SCOPES = ['api'] as const;

/**
 * Scopes the server asks GitLab for when the admin chose push through
 * External bots: `api`, and `admin_mode`, without which an administrator's
 * token cannot use the admin API on an instance with Admin Mode (GitLab:
 * "administrators must create a personal access token or OAuth token with
 * the `admin_mode` scope").
 */
export const GITLAB_EXTERNAL_BOT_OAUTH_SCOPES = ['api', 'admin_mode'] as const;

/**
 * How GitLab can confine a push credential (a project access token) to the
 * session's project, for reads too.
 *
 * @remarks
 * A project access token belongs to a bot user that GitLab treats as an
 * internal user: "If an internal user creates a project access token, that
 * token can access all projects that have visibility level set to
 * Internal" (docs.gitlab.com, project access tokens). Its
 * `write_repository` scope includes clone, so without a confinement a
 * sandbox could clone every Internal project of the instance.
 *
 * - `no_internal_visibility`: gitlab.com, which does not offer Internal
 *   visibility (it is a Self-Managed and Dedicated feature): the token can
 *   read its project and public projects, which anyone can.
 * - `external_bot`: the server marks the token's bot user External with the
 *   admin API (`PUT /users/:id`, `external=true`) and reads it back before it
 *   hands the token out. An External user "can access internal or private
 *   groups and projects where they are members" only (docs.gitlab.com,
 *   external users), and the bot is a member of its project alone. Needs a
 *   connection whose user is an administrator, with `admin_mode`: opt-in.
 */
export const GITLAB_PUSH_CONFINEMENTS = ['no_internal_visibility', 'external_bot'] as const;

/** How GitLab confines a push credential, see {@link GITLAB_PUSH_CONFINEMENTS}. */
export type GitLabPushConfinement = (typeof GITLAB_PUSH_CONFINEMENTS)[number];

/** Outcome of {@link gitLabPushConfinement}. */
export type GitLabPushConfinementDecision =
  | {
      /** How GitLab confines the connection's push credentials. */
      confinement: GitLabPushConfinement;
      /** No limitation. */
      reason: null;
    }
  | {
      /** None: the connection does not declare `repository_push`. */
      confinement: null;
      /** The limitation's reason. */
      reason: 'push_not_confined' | 'admin_required';
    };

/**
 * Decides, at each check of a GitLab connection, whether it may declare
 * `repository_push`, and under which confinement.
 *
 * @remarks
 * gitlab.com: `no_internal_visibility`. Elsewhere, only with the admin's
 * opt-in (`pushThroughExternalBots`) and a connection that can use the
 * admin API: the user is an administrator (`GET /user`: `is_admin: true`)
 * and the authorization granted `admin_mode`; then `external_bot`,
 * otherwise `admin_required`. Without the opt-in: `push_not_confined`. The
 * `external_bot` confinement is verified again for each token: a bot the
 * server cannot mark and read back as External gets its token revoked, and
 * the request answers `forbidden`.
 *
 * @param input - The connection's base URL, the opt-in, whether its user
 *   is an administrator (null when unknown) and the scopes granted.
 * @returns The confinement, or the reason push is unavailable.
 */
export function gitLabPushConfinement(input: {
  baseUrl: string;
  pushThroughExternalBots: boolean;
  isAdmin: boolean | null;
  scopes: readonly string[];
}): GitLabPushConfinementDecision {
  if (input.baseUrl === GITLAB_COM_BASE_URL) {
    return { confinement: 'no_internal_visibility', reason: null };
  }
  if (!input.pushThroughExternalBots) return { confinement: null, reason: 'push_not_confined' };
  return input.isAdmin === true && input.scopes.includes('admin_mode')
    ? { confinement: 'external_bot', reason: null }
    : { confinement: null, reason: 'admin_required' };
}

/** Path that registers a GitLab OAuth application (`POST`, {@link RegisterGitLabRequestSchema}). */
export const GITLAB_APPLICATIONS_PATH = `${SOURCE_CONTROL_API_PATH}/gitlab/applications`;

/** Path GitLab sends the browser to with the code (`GET`), the redirect URI of the application. */
export const GITLAB_OAUTH_CALLBACK_PATH = `${SOURCE_CONTROL_API_PATH}/gitlab/callback`;

/**
 * Path that starts the authorization of a GitLab connection (`POST`,
 * answered with {@link GitLabAuthorizationStartSchema}).
 *
 * @param connectionId - Connection id.
 * @returns The path, for example `/api/source-control/gitlab/<id>/authorize`.
 * @throws ZodError when the id is not a UUID.
 */
export function gitLabAuthorizePath(connectionId: string): string {
  return `${SOURCE_CONTROL_API_PATH}/gitlab/${IdSchema.parse(connectionId)}/authorize`;
}

/** Refresh a GitLab access token when it has less than this left, in milliseconds. */
export const GITLAB_TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

/** Longest GitLab application secret, in characters. */
export const MAX_GITLAB_APPLICATION_SECRET_LENGTH = 1024;

/** Schema of a GitLab OAuth application id. */
export const GitLabApplicationIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9._-]+$/, 'Invalid application id');

/**
 * Schema of a GitLab OAuth application secret: write-only, sealed by the
 * server, never answered. At least `MIN_SECRET_LENGTH` characters, so it can
 * be redacted, without spaces or control characters.
 */
export const GitLabApplicationSecretSchema = z
  .string()
  .trim()
  .min(MIN_SECRET_LENGTH)
  .max(MAX_GITLAB_APPLICATION_SECRET_LENGTH)
  .refine(isPrintableToken, 'Secret must not contain spaces or control characters');

/**
 * Schema of `POST /api/source-control/gitlab/applications`: register a
 * GitLab OAuth application. Answered 201 with the connection,
 * `action_required` (`authorization_required`); the browser then starts the
 * authorization ({@link gitLabAuthorizePath}).
 *
 * @remarks
 * The application is created on GitLab by the admin with the redirect URI
 * and scopes of {@link SourceControlOptionsSchema}. `secret` is write-only.
 * `pushThroughExternalBots` (default false): on a GitLab that is not
 * gitlab.com, let workers push through project access tokens whose bot the
 * server makes External ({@link GITLAB_PUSH_CONFINEMENTS}); the user who
 * authorizes must then be an administrator, the authorization asks
 * {@link GITLAB_EXTERNAL_BOT_OAUTH_SCOPES}, and the server holds an
 * administrator's token.
 * `displayName` defaults to the host of the base URL.
 */
export const RegisterGitLabRequestSchema = z.object({
  baseUrl: SourceControlBaseUrlSchema.default(GITLAB_COM_BASE_URL),
  applicationId: GitLabApplicationIdSchema,
  secret: GitLabApplicationSecretSchema,
  displayName: SourceControlDisplayNameSchema.nullish().transform(orNull),
  pushThroughExternalBots: z.boolean().default(false),
});

/** Body of `POST /api/source-control/gitlab/applications`. */
export type RegisterGitLabRequest = z.input<typeof RegisterGitLabRequestSchema>;

/**
 * Builds the authorization URL of a GitLab connection.
 *
 * @param input - `baseUrl` of the GitLab, the `applicationId`, the
 *   `redirectUri` registered in the application, the flow's `state`, the
 *   PKCE `codeChallenge` (base64url SHA-256 of the verifier the server
 *   keeps), and `pushThroughExternalBots`, the connection's opt-in.
 * @returns `<baseUrl>/oauth/authorize?…` with `response_type=code`, the
 *   scopes of {@link GITLAB_OAUTH_SCOPES} (or
 *   {@link GITLAB_EXTERNAL_BOT_OAUTH_SCOPES} with the opt-in) and
 *   `code_challenge_method=S256`.
 */
export function gitLabAuthorizeUrl(input: {
  baseUrl: string;
  applicationId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  pushThroughExternalBots?: boolean;
}): string {
  const scopes =
    input.pushThroughExternalBots === true ? GITLAB_EXTERNAL_BOT_OAUTH_SCOPES : GITLAB_OAUTH_SCOPES;
  const params = new URLSearchParams({
    client_id: input.applicationId,
    redirect_uri: input.redirectUri,
    response_type: 'code',
    state: input.state,
    scope: scopes.join(' '),
    code_challenge: input.codeChallenge,
    code_challenge_method: 'S256',
  });
  return `${input.baseUrl}/oauth/authorize?${params.toString()}`;
}

/**
 * Returns the page where a GitLab user manages their OAuth applications, for
 * a link next to the registration form.
 *
 * @param baseUrl - The GitLab's base URL.
 * @returns `<baseUrl>/-/user_settings/applications`.
 */
export function gitLabApplicationsUrl(baseUrl: string): string {
  return `${baseUrl}/-/user_settings/applications`;
}

/** Schema of the answer of {@link gitLabAuthorizePath}: where to send the browser. */
export const GitLabAuthorizationStartSchema = z.object({
  /** GitLab's authorization page ({@link gitLabAuthorizeUrl}). */
  authorizeUrl: z.string().min(1),
  state: SourceControlStateSchema,
  /** When the state expires ({@link GITLAB_AUTHORIZATION_STATE_TTL_MS}). */
  expiresAt: TimestampSchema,
});

/** Answer of the route that starts a GitLab authorization. */
export type GitLabAuthorizationStart = z.infer<typeof GitLabAuthorizationStartSchema>;

/**
 * Schema of the query GitLab sends back: `code` and `state`, or `error`
 * (`access_denied` when the user refused) and `state`.
 *
 * @remarks
 * Lenient on purpose: a missing or malformed state is answered with a
 * redirect (`state_invalid`), never a JSON error a browser would show raw.
 */
export const GitLabCallbackQuerySchema = z.object({
  code: z.string().max(512).optional().catch(undefined),
  state: z.string().max(512).optional().catch(undefined),
  error: z.string().max(100).optional().catch(undefined),
});

/** Query GitLab sends back. */
export type GitLabCallbackQuery = z.infer<typeof GitLabCallbackQuerySchema>;

/*
 * Which connection serves a repository.
 */

/** Longest segment of a repository path, in characters. */
const MAX_PATH_SEGMENT_LENGTH = 255;

/** Most nested GitLab groups above a project (GitLab's limit). */
const MAX_GITLAB_GROUP_DEPTH = 20;

/** A repository a connection serves: `owner` is the namespace (`group/subgroup` on GitLab). */
export interface SourceControlRepository {
  /** Account or namespace path; GitLab's nested groups keep their `/`. */
  owner: string;
  /** Repository (project) name. */
  name: string;
}

/**
 * Names the repository a URL designates on a provider's host, without
 * asking it.
 *
 * @remarks
 * Only the providers this version knows can name a repository: another
 * one's connection never serves one here. The URL must be `https` (or
 * `http` to a loopback host, as base URLs may be), on exactly
 * `repositoryHost` (no subdomain, no other port), without credentials,
 * query or fragment; a trailing `/` and `.git` are dropped. GitHub:
 * `owner/name`, each of letters, digits, `.`, `_` and `-`, not `.` or `..`.
 * GitLab: one or more namespaces then the project (at most 20 groups,
 * GitLab's limit), each segment starting with a letter, a digit or `_`, then
 * letters, digits, `.`, `_` and `-` (so never `-`, which GitLab keeps for its
 * own pages).
 *
 * @param provider - The provider, known or not.
 * @param repositoryHost - Host of its repository URLs ({@link repositoryHostOf}).
 * @param repoUrl - Repository URL.
 * @returns The repository, or null when the URL is not one of that host.
 */
export function sourceControlRepositoryOf(
  provider: string,
  repositoryHost: string,
  repoUrl: string,
): SourceControlRepository | null {
  if (!isKnownSourceControlProvider(provider)) return null;
  const url = URL.parse(repoUrl);
  if (url === null || url.host.toLowerCase() !== repositoryHost.toLowerCase()) return null;
  const loopback = url.protocol === 'http:' && LOOPBACK_HOSTS.includes(url.hostname);
  if (url.protocol !== 'https:' && !loopback) return null;
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    return null;
  }
  const segments = url.pathname
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .split('/')
    .slice(1);
  if (segments.some((segment) => segment === '' || segment.length > MAX_PATH_SEGMENT_LENGTH)) {
    return null;
  }
  if (provider === 'github') {
    const [owner, name, ...rest] = segments;
    if (owner === undefined || name === undefined || rest.length > 0) return null;
    const valid = (part: string): boolean =>
      /^[A-Za-z0-9._-]{1,100}$/.test(part) && part !== '.' && part !== '..';
    return valid(owner) && valid(name) ? { owner, name } : null;
  }
  if (segments.length < 2 || segments.length > MAX_GITLAB_GROUP_DEPTH + 1) return null;
  if (!segments.every((segment) => /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(segment))) return null;
  const name = segments.at(-1) ?? '';
  if (name.toLowerCase().endsWith('.atom')) return null;
  return { owner: segments.slice(0, -1).join('/'), name };
}

/**
 * What a connection reaches of one account: an installation of a GitHub
 * App on a user or organisation.
 */
export interface SourceControlAccountReach {
  /** Login of the account, compared without case. */
  account: string;
  /**
   * Its repositories the connection reaches: `all` of them, the names of the
   * selected ones (compared without case), or null when the selection is
   * not known (the server could not list it).
   */
  repositories: 'all' | readonly string[] | null;
}

/** What {@link rankSourceControlConnections} knows of a connection. */
export interface SourceControlCandidate {
  /** Connection id. */
  id: string;
  /** The provider, known or not. */
  provider: string;
  /** Where the connection comes from. */
  source: SourceControlConnectionSource;
  /** Host of its repository URLs ({@link repositoryHostOf}). */
  repositoryHost: string;
  /** Creation time (ISO 8601); the environment's connection uses the server's start. */
  createdAt: string;
  /**
   * What it reaches: the installations of a GitHub App (suspended ones left
   * out), or null when it reaches whatever its user can (GitLab).
   */
  reach: readonly SourceControlAccountReach[] | null;
}

/**
 * How well a connection is known to reach a repository.
 *
 * @remarks
 * `repository`: an installation on the owner includes it (all repositories,
 * or the repository among the selected ones), or the connection reaches
 * what its user can. `account`: an installation on the owner whose
 * selection is not known. `none`: no installation on the owner, or one whose
 * known selection leaves the repository out.
 */
export const SOURCE_CONTROL_COVERAGES = ['repository', 'account', 'none'] as const;

/** How well a connection reaches a repository, see {@link SOURCE_CONTROL_COVERAGES}. */
export type SourceControlCoverage = (typeof SOURCE_CONTROL_COVERAGES)[number];

/**
 * Tells how well a connection is known to reach a repository.
 *
 * @param reach - The connection's reach ({@link SourceControlCandidate}).
 * @param repository - The repository, as {@link sourceControlRepositoryOf} named it.
 * @returns Its coverage, see {@link SOURCE_CONTROL_COVERAGES}.
 */
export function sourceControlCoverage(
  reach: readonly SourceControlAccountReach[] | null,
  repository: SourceControlRepository,
): SourceControlCoverage {
  if (reach === null) return 'repository';
  const owner = repository.owner.toLowerCase();
  const name = repository.name.toLowerCase();
  let best: SourceControlCoverage = 'none';
  for (const installation of reach) {
    if (installation.account.toLowerCase() !== owner) continue;
    if (installation.repositories === 'all') return 'repository';
    if (installation.repositories === null) {
      best = 'account';
    } else if (installation.repositories.some((selected) => selected.toLowerCase() === name)) {
      return 'repository';
    }
  }
  return best;
}

/** A repository and a connection that may serve it, from {@link rankSourceControlConnections}. */
export interface SourceControlMatch<T extends SourceControlCandidate> {
  /** The connection. */
  connection: T;
  /** The repository on its provider. */
  repository: SourceControlRepository;
  /** How well the connection is known to reach it. */
  coverage: SourceControlCoverage;
}

/** Order of the coverages, best first. */
const COVERAGE_RANK: Readonly<Record<SourceControlCoverage, number>> = {
  repository: 0,
  account: 1,
  none: 2,
};

/**
 * Orders the connections that may serve a repository URL, best first.
 *
 * @remarks
 * Replaces the `ORCH_GITHUB_HOST`-only rule, and stays a security boundary:
 * a VCS client sends a credential to the host of the URL it asked about, so
 * only connections on the URL's own host are listed
 * ({@link sourceControlRepositoryOf}); the others never serve it. Among
 * them:
 * 1. by coverage of the repository itself ({@link sourceControlCoverage}):
 *    an App installed on the repository before one installed on its owner
 *    with an unknown selection, before one that does not reach it;
 * 2. then a connection of the settings before the environment's one: the
 *    `ORCH_GITHUB_*` App is the fallback;
 * 3. then the oldest, then the smallest id, so the order never depends on
 *    the order of the list.
 *
 * The server uses the first, and moves to the next only when the provider
 * says that the connection is not installed on the repository (GitHub's 404
 * to `GET /repos/{owner}/{repo}/installation`); any other failure is that
 * connection's answer. When every one is refused, the first one's refusal
 * is the answer (`repository_unavailable`, which says more than
 * `not_configured`). An empty list, that is `not_configured`, only when no
 * connection is on that host.
 *
 * @param repoUrl - Repository URL of the project or session.
 * @param candidates - Every connection of the server, any status.
 * @returns The connections of the URL's host, best first.
 */
export function rankSourceControlConnections<T extends SourceControlCandidate>(
  repoUrl: string,
  candidates: readonly T[],
): SourceControlMatch<T>[] {
  const matches = candidates.flatMap((connection) => {
    const repository = sourceControlRepositoryOf(
      connection.provider,
      connection.repositoryHost,
      repoUrl,
    );
    if (repository === null) return [];
    return [
      { connection, repository, coverage: sourceControlCoverage(connection.reach, repository) },
    ];
  });
  return matches.sort(
    (a, b) =>
      COVERAGE_RANK[a.coverage] - COVERAGE_RANK[b.coverage] ||
      Number(a.connection.source === 'environment') -
        Number(b.connection.source === 'environment') ||
      Date.parse(a.connection.createdAt) - Date.parse(b.connection.createdAt) ||
      (a.connection.id < b.connection.id ? -1 : a.connection.id > b.connection.id ? 1 : 0),
  );
}

/**
 * Chooses the connection that serves a repository URL first: the head of
 * {@link rankSourceControlConnections}.
 *
 * @param repoUrl - Repository URL of the project or session.
 * @param candidates - Every connection of the server, any status.
 * @returns The best connection and the repository, or null when no
 *   connection is on the URL's host (`not_configured`).
 */
export function selectSourceControlConnection<T extends SourceControlCandidate>(
  repoUrl: string,
  candidates: readonly T[],
): SourceControlMatch<T> | null {
  return rankSourceControlConnections(repoUrl, candidates)[0] ?? null;
}

/**
 * Schema of the connection that serves a project's repository
 * (`Project.sourceControl`), as {@link selectSourceControlConnection} chose
 * it when the project was read: what a client needs to show the project's
 * source control and offer only what it can do.
 */
export const ProjectSourceControlSchema = z.object({
  connectionId: IdSchema,
  provider: SourceControlNameSchema,
  vcs: SourceControlNameSchema,
  displayName: z.string(),
  status: SourceControlConnectionStatusSchema,
  /**
   * The connection's capabilities for this repository
   * ({@link SOURCE_CONTROL_CAPABILITIES}): without `repository_push` while
   * the provider's refusal of push credentials for it is active
   * ({@link isPushRefusalActive}).
   */
  capabilities: z.array(SourceControlNameSchema).max(50),
  /**
   * The connection's limitations, plus `push_refused` for this repository
   * ("Workers cannot push to this project").
   */
  limitations: z.array(SourceControlLimitationSchema).max(50),
});

/** The connection that serves a project's repository. */
export type ProjectSourceControl = z.infer<typeof ProjectSourceControlSchema>;
