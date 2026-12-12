import { z } from 'zod';
import { HttpsUrlSchema, IdSchema, MIN_SECRET_LENGTH, TimestampSchema } from './common.js';
import { APP_DISPLAY_NAME } from './naming.js';
import { type GitHost, GitHostSchema } from './pull-requests.js';

/*
 * Git host connections: the GitHub Apps and GitLab accounts the server works
 * with, connected from the app by an admin instead of environment variables.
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
 * like project environment values and never leave the server: no schema of
 * this module has a field for one in a response. The GitHub App configured
 * with `ORCH_GITHUB_*` variables stays supported and is listed as a
 * read-only connection. See docs/protocol.md, "Git hosts".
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

/** Base URL of github.com, the default of a GitHub connection. */
export const GITHUB_COM_BASE_URL = 'https://github.com';

/** REST API of github.com; a GitHub Enterprise Server serves its own under `/api/v3`. */
export const GITHUB_COM_API_URL = 'https://api.github.com';

/** Base URL of gitlab.com, the default of a GitLab connection. */
export const GITLAB_COM_BASE_URL = 'https://gitlab.com';

/** Longest base URL, in characters. */
export const MAX_GIT_HOST_BASE_URL_LENGTH = 500;

/** Host names a plain `http` base URL may have: the machine itself, for tests and local development. */
const LOOPBACK_HOSTS: readonly string[] = ['localhost', '127.0.0.1', '[::1]'];

/**
 * Normalises the base URL of a git host: its origin.
 *
 * @remarks
 * A base URL is where the host serves its web pages and repositories:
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
export function normalizeGitHostBaseUrl(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_GIT_HOST_BASE_URL_LENGTH) return null;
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
 * Schema of a git host base URL in a request ({@link normalizeGitHostBaseUrl}).
 * Parses to the normalised origin.
 */
export const GitHostBaseUrlSchema = z
  .string()
  .max(MAX_GIT_HOST_BASE_URL_LENGTH)
  .refine(
    (value) => normalizeGitHostBaseUrl(value) !== null,
    'Expected the https origin of the git host, for example https://gitlab.example.com',
  )
  .transform((value) => normalizeGitHostBaseUrl(value) ?? value);

/**
 * Returns the host of the repository URLs of a base URL: the one part of a
 * repository URL that decides which connection serves it.
 *
 * @param baseUrl - A normalised base URL ({@link normalizeGitHostBaseUrl}).
 * @returns The host in lowercase, with its port when it is not the default.
 */
export function gitHostWebHost(baseUrl: string): string {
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

/**
 * Where a connection comes from.
 *
 * @remarks
 * `settings`: connected from the app by an admin, stored in Postgres.
 * `environment`: the GitHub App of the `ORCH_GITHUB_*` variables; listed
 * read-only, changed by changing the variables.
 */
export const GIT_HOST_CONNECTION_SOURCES = ['settings', 'environment'] as const;

/** Schema of a connection source. */
export const GitHostConnectionSourceSchema = z.enum(GIT_HOST_CONNECTION_SOURCES);

/** Where a connection comes from, see {@link GIT_HOST_CONNECTION_SOURCES}. */
export type GitHostConnectionSource = z.infer<typeof GitHostConnectionSourceSchema>;

/**
 * Id of the connection of the `ORCH_GITHUB_*` variables, which has no row:
 * the same on every server, so a link to it stays valid across restarts.
 */
export const ENVIRONMENT_GIT_HOST_CONNECTION_ID = '00000000-0000-4000-8000-000000000000';

/**
 * States of a connection.
 *
 * @remarks
 * - `connected`: usable: a GitHub App with at least one installation, a
 *   GitLab connection with a working authorization.
 * - `pending_install`: a GitHub App that is installed nowhere yet (or whose
 *   installations were all removed); install it to use it.
 * - `pending_authorization`: a registered GitLab application nobody
 *   authorized yet.
 * - `error`: the last check failed; `statusReason` says why.
 */
export const GIT_HOST_CONNECTION_STATUSES = [
  'connected',
  'pending_install',
  'pending_authorization',
  'error',
] as const;

/** Schema of a connection status. */
export const GitHostConnectionStatusSchema = z.enum(GIT_HOST_CONNECTION_STATUSES);

/** State of a connection, see {@link GIT_HOST_CONNECTION_STATUSES}. */
export type GitHostConnectionStatus = z.infer<typeof GitHostConnectionStatusSchema>;

/**
 * Why a connection is in `error`.
 *
 * @remarks
 * - `credentials_rejected`: the host refuses the stored credentials (the
 *   GitHub App was deleted or its key revoked; the GitLab application was
 *   deleted or its secret renewed). Connect again.
 * - `authorization_revoked`: GitLab refused the refresh token (the user
 *   revoked the authorization, or a refresh was lost). Authorize again.
 * - `key_unavailable`: the server cannot open the stored secrets: the
 *   encryption key (`ORCH_ENVIRONMENT_KEY`) is missing or is not the one
 *   that sealed them.
 * - `host_unavailable`: the host failed or did not answer at the last
 *   check; the next successful check clears it.
 */
export const GIT_HOST_CONNECTION_ERROR_REASONS = [
  'credentials_rejected',
  'authorization_revoked',
  'key_unavailable',
  'host_unavailable',
] as const;

/** Schema of a connection error reason. */
export const GitHostConnectionErrorReasonSchema = z.enum(GIT_HOST_CONNECTION_ERROR_REASONS);

/** Why a connection is in `error`, see {@link GIT_HOST_CONNECTION_ERROR_REASONS}. */
export type GitHostConnectionErrorReason = z.infer<typeof GitHostConnectionErrorReasonSchema>;

/** Longest display name of a connection, in characters. */
export const MAX_GIT_HOST_DISPLAY_NAME_LENGTH = 100;

/** Longest status message of a connection, in characters. */
export const MAX_GIT_HOST_STATUS_MESSAGE_LENGTH = 500;

/** Most connections stored on a server (the environment's one is not counted). */
export const MAX_GIT_HOST_CONNECTIONS = 20;

/** Most installations of one GitHub App a connection lists. */
export const MAX_GITHUB_INSTALLATIONS = 100;

/** Schema of a connection's display name in a request. */
export const GitHostDisplayNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_GIT_HOST_DISPLAY_NAME_LENGTH);

/** Schema of a numeric identifier of the host (an installation, a user), as text. */
const HostNumericIdSchema = z.string().regex(/^\d{1,20}$/, 'Expected a numeric id');

/**
 * Schema of one installation of a GitHub App: an account (user or
 * organisation) that installed it, and which of its repositories it reaches.
 */
export const GitHubInstallationSchema = z.strictObject({
  /** Installation id on GitHub. */
  id: HostNumericIdSchema,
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

/** Schema of what a GitHub connection is and reaches; no secret. */
export const GitHubConnectionInfoSchema = z.strictObject({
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
  /** True when the server verifies the App's webhook deliveries (it holds a webhook secret). */
  webhooks: z.boolean(),
  /** Where the App is installed. */
  installations: z.array(GitHubInstallationSchema).max(MAX_GITHUB_INSTALLATIONS),
});

/** What a GitHub connection is and reaches. */
export type GitHubConnectionInfo = z.infer<typeof GitHubConnectionInfoSchema>;

/** Schema of the GitLab user a connection acts as. */
export const GitLabUserSchema = z.strictObject({
  /** User id on GitLab. */
  id: HostNumericIdSchema,
  username: z.string().min(1).max(255),
  /** Full name; empty when the user has none. */
  name: z.string().max(255),
  /** The user's page, or null. */
  webUrl: HttpsUrlSchema.nullable(),
});

/** The GitLab user a connection acts as. */
export type GitLabUser = z.infer<typeof GitLabUserSchema>;

/** Schema of what a GitLab connection is and reaches; no secret. */
export const GitLabConnectionInfoSchema = z.strictObject({
  /** The OAuth application's id (public: GitLab shows it in authorization URLs). */
  applicationId: z.string().min(1).max(255),
  /** Scopes the authorization granted; empty before authorization. */
  scopes: z.array(z.string().min(1).max(100)).max(50),
  /** The user who authorized, whose projects the connection reaches; null before authorization. */
  user: GitLabUserSchema.nullable(),
  /** When the user authorized, or null. */
  authorizedAt: TimestampSchema.nullable(),
});

/** What a GitLab connection is and reaches. */
export type GitLabConnectionInfo = z.infer<typeof GitLabConnectionInfoSchema>;

/**
 * Schema of a git host connection as the API returns it:
 * `GET /api/git-hosts` and `GET /api/git-hosts/:id`.
 *
 * @remarks
 * Strict, nested objects included: a body with any other field (a key, a
 * token) is refused, so a server that put a secret there by mistake fails
 * the client's parse instead of showing it. `github` is set exactly for a
 * GitHub connection and `gitlab` for a GitLab one; `statusReason` exactly
 * when the status is `error`.
 */
export const GitHostConnectionSchema = z
  .strictObject({
    id: IdSchema,
    kind: GitHostSchema,
    source: GitHostConnectionSourceSchema,
    displayName: z.string().min(1).max(MAX_GIT_HOST_DISPLAY_NAME_LENGTH),
    /** Origin of the host's pages ({@link normalizeGitHostBaseUrl}). */
    baseUrl: z.string().min(1).max(MAX_GIT_HOST_BASE_URL_LENGTH),
    /** Host of the repository URLs it serves ({@link gitHostWebHost}). */
    webHost: z.string().min(1).max(MAX_GIT_HOST_BASE_URL_LENGTH),
    /** REST API base URL the server calls. */
    apiUrl: z.string().min(1).max(MAX_GIT_HOST_BASE_URL_LENGTH),
    status: GitHostConnectionStatusSchema,
    /** Why the status is `error`; null otherwise. */
    statusReason: GitHostConnectionErrorReasonSchema.nullable(),
    /** The host's words about the last failure, redacted; null when none. */
    statusMessage: z.string().max(MAX_GIT_HOST_STATUS_MESSAGE_LENGTH).nullable(),
    github: GitHubConnectionInfoSchema.nullable(),
    gitlab: GitLabConnectionInfoSchema.nullable(),
    createdAt: TimestampSchema,
    updatedAt: TimestampSchema,
    /** When the server last asked the host about the connection, or null. */
    checkedAt: TimestampSchema.nullable(),
  })
  .refine(
    (connection) =>
      (connection.kind === 'github') === (connection.github !== null) &&
      (connection.kind === 'gitlab') === (connection.gitlab !== null),
    'A connection carries the details of its own kind only',
  )
  .refine(
    (connection) => (connection.status === 'error') === (connection.statusReason !== null),
    'A connection has a status reason exactly when its status is error',
  );

/** A git host connection, see {@link GitHostConnectionSchema}. */
export type GitHostConnection = z.infer<typeof GitHostConnectionSchema>;

/**
 * Schema of `GET /api/git-hosts`: every connection, the environment's one
 * included, oldest first.
 */
export const GitHostConnectionListSchema = z
  .array(GitHostConnectionSchema)
  .max(MAX_GIT_HOST_CONNECTIONS + 1);

/** Response of `GET /api/git-hosts`. */
export type GitHostConnectionList = z.infer<typeof GitHostConnectionListSchema>;

/**
 * Schema of `GET /api/git-hosts/options`: what the settings page needs
 * before it starts a connection.
 */
export const GitHostOptionsSchema = z.object({
  /** Origin the server puts in the URLs it gives the git hosts (`ORCH_PUBLIC_ORIGIN`, or the request's). */
  publicOrigin: z.string().min(1).max(MAX_GIT_HOST_BASE_URL_LENGTH),
  /** False when the server has no encryption key: no connection can be stored. */
  encryptionAvailable: z.boolean(),
  /** True when a GitHub App created now gets an active webhook ({@link buildGitHubAppManifest}). */
  githubWebhooks: z.boolean(),
  /** The callback URL to enter in a GitLab OAuth application ({@link GITLAB_OAUTH_CALLBACK_PATH}). */
  gitlabRedirectUri: z.string().min(1).max(MAX_GIT_HOST_BASE_URL_LENGTH),
  /** The scopes to tick in that application ({@link GITLAB_OAUTH_SCOPES}). */
  gitlabScopes: z.array(z.string().min(1)),
});

/** Response of `GET /api/git-hosts/options`. */
export type GitHostOptions = z.infer<typeof GitHostOptionsSchema>;

/**
 * Error codes of the git host routes (JSON answers).
 *
 * @remarks
 * - `admin_required`: the account is not an admin (`Me.admin`).
 * - `not_found`: no such connection.
 * - `encryption_key_missing`: the server has no `ORCH_ENVIRONMENT_KEY`, so
 *   it cannot store a connection's secrets; checked before the host is
 *   asked to create anything.
 * - `already_connected`: a GitLab connection for this base URL exists, or
 *   the base URL is served by a connection of the other kind.
 * - `environment_managed`: the connection comes from the environment; change
 *   the `ORCH_GITHUB_*` variables instead.
 * - `wrong_kind`: the route is for the other kind of connection.
 * - `limit_reached`: {@link MAX_GIT_HOST_CONNECTIONS} connections, or
 *   {@link MAX_PENDING_GIT_HOST_STATES} flows started and not finished.
 * - `rate_limited`: the git host's rate limit.
 * - `host_unavailable`: the git host failed or did not answer.
 * - `internal`: anything else.
 */
export const GIT_HOST_ERROR_CODES = [
  'admin_required',
  'not_found',
  'encryption_key_missing',
  'already_connected',
  'environment_managed',
  'wrong_kind',
  'limit_reached',
  'rate_limited',
  'host_unavailable',
  'internal',
] as const;

/** Schema of a git host error code. */
export const GitHostErrorCodeSchema = z.enum(GIT_HOST_ERROR_CODES);

/** A git host error code, see {@link GIT_HOST_ERROR_CODES}. */
export type GitHostErrorCode = z.infer<typeof GitHostErrorCodeSchema>;

/** HTTP status of each git host error code. */
export const GIT_HOST_ERROR_HTTP_STATUS: Readonly<Record<GitHostErrorCode, number>> = {
  admin_required: 403,
  not_found: 404,
  encryption_key_missing: 409,
  already_connected: 409,
  environment_managed: 409,
  wrong_kind: 409,
  limit_reached: 409,
  rate_limited: 429,
  host_unavailable: 502,
  internal: 500,
};

/** Path of the connection list (`GET`). Every route under it needs an admin's login. */
export const GIT_HOSTS_API_PATH = '/api/git-hosts';

/** Path of the options of the settings page (`GET`, {@link GitHostOptionsSchema}). */
export const GIT_HOST_OPTIONS_PATH = `${GIT_HOSTS_API_PATH}/options`;

/**
 * Path of one connection: `GET` reads it, `DELETE` removes it (204).
 *
 * @param connectionId - Connection id.
 * @returns The path, for example `/api/git-hosts/<id>`.
 * @throws ZodError when the id is not a UUID.
 */
export function gitHostConnectionPath(connectionId: string): string {
  return `${GIT_HOSTS_API_PATH}/${IdSchema.parse(connectionId)}`;
}

/**
 * Path that asks the host about a connection now (`POST`): its
 * installations or user, and its status. Answers the connection.
 *
 * @param connectionId - Connection id.
 * @returns The path, for example `/api/git-hosts/<id>/check`.
 * @throws ZodError when the id is not a UUID.
 */
export function gitHostCheckPath(connectionId: string): string {
  return `${gitHostConnectionPath(connectionId)}/check`;
}

/**
 * Pattern of the `state` of a connection flow: 256 random bits in base64url
 * (43 characters), single-use, bound to the admin who started the flow.
 */
export const GIT_HOST_STATE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** Schema of a flow `state` ({@link GIT_HOST_STATE_PATTERN}). */
export const GitHostStateSchema = z.string().regex(GIT_HOST_STATE_PATTERN, 'Invalid state');

/** How long the state of a GitHub App creation lives, in milliseconds: GitHub's limit for the whole flow. */
export const GITHUB_MANIFEST_STATE_TTL_MS = 60 * 60 * 1000;

/** How long the state of a GitLab authorization lives, in milliseconds. */
export const GITLAB_AUTHORIZATION_STATE_TTL_MS = 10 * 60 * 1000;

/** Most flows one admin may have started and not finished (states alive). */
export const MAX_PENDING_GIT_HOST_STATES = 10;

/**
 * Path of the settings page of the web app, where every browser callback
 * ends (`303 See Other`), with a {@link GitHostRedirectQuerySchema} query.
 */
export const GIT_HOSTS_SETTINGS_PAGE_PATH = '/settings/git-hosts';

/**
 * What a browser callback achieved.
 *
 * @remarks
 * `installed`: GitHub sent the admin back after an installation (or a change
 * of one). `install_requested`: an organisation member asked its owners to
 * install the App; it waits for them. `authorized`: a GitLab connection
 * works.
 */
export const GIT_HOST_REDIRECT_OUTCOMES = ['installed', 'install_requested', 'authorized'] as const;

/** What a browser callback achieved, see {@link GIT_HOST_REDIRECT_OUTCOMES}. */
export type GitHostRedirectOutcome = (typeof GIT_HOST_REDIRECT_OUTCOMES)[number];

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
 * - `host_unavailable`: the git host failed or did not answer.
 * - `internal`: anything else.
 */
export const GIT_HOST_CALLBACK_ERROR_CODES = [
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

/** Why a browser callback failed, see {@link GIT_HOST_CALLBACK_ERROR_CODES}. */
export type GitHostCallbackErrorCode = (typeof GIT_HOST_CALLBACK_ERROR_CODES)[number];

/**
 * Schema of the query of the settings page after a browser callback.
 *
 * @remarks
 * Lenient: a value this client does not know (a newer server's code) reads
 * as absent, and the page shows the connection without a message.
 */
export const GitHostRedirectQuerySchema = z.object({
  /** The connection the flow was about, when known. */
  connection: IdSchema.optional().catch(undefined),
  outcome: z.enum(GIT_HOST_REDIRECT_OUTCOMES).optional().catch(undefined),
  error: z.enum(GIT_HOST_CALLBACK_ERROR_CODES).optional().catch(undefined),
});

/** Query of the settings page after a browser callback. */
export type GitHostRedirectQuery = z.infer<typeof GitHostRedirectQuerySchema>;

/**
 * Builds the address a browser callback sends the browser to.
 *
 * @param query - The connection, and the outcome or the error.
 * @returns A path of the web app, for example
 *   `/settings/git-hosts?connection=<id>&outcome=installed`.
 */
export function gitHostsSettingsUrl(query: GitHostRedirectQuery): string {
  const params = new URLSearchParams();
  if (query.connection !== undefined) params.set('connection', query.connection);
  if (query.outcome !== undefined) params.set('outcome', query.outcome);
  if (query.error !== undefined) params.set('error', query.error);
  const search = params.toString();
  return search === '' ? GIT_HOSTS_SETTINGS_PAGE_PATH : `${GIT_HOSTS_SETTINGS_PAGE_PATH}?${search}`;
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
 * comments, `checks` and `statuses` to read CI results, `metadata` (GitHub
 * always grants it).
 * Neither `actions` nor `workflows`: nothing asks for them, so a worker
 * cannot push a change to `.github/workflows` through such an App.
 */
export const GITHUB_APP_PERMISSIONS = {
  contents: 'write',
  pull_requests: 'write',
  checks: 'read',
  statuses: 'read',
  metadata: 'read',
} as const;

/**
 * Webhook events of a GitHub App created from the app: the ones that make
 * the pull request sync read again (docs/github.md, "Webhook"). Each needs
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
 * Schema of `POST /api/git-hosts/github/manifest`: start creating a GitHub
 * App.
 *
 * @remarks
 * `organization`: create the App under that organisation (the admin must
 * be one of its owners on GitHub); null: under the admin's own account.
 * `appName`: the App's name on GitHub ({@link defaultGitHubAppName} when
 * null); the admin can still change it on GitHub's page.
 */
export const StartGitHubAppRequestSchema = z.object({
  baseUrl: GitHostBaseUrlSchema.default(GITHUB_COM_BASE_URL),
  organization: GitHubOrganizationSchema.nullish().transform(orNull),
  appName: GitHubAppNameSchema.nullish().transform(orNull),
});

/** Body of `POST /api/git-hosts/github/manifest`. */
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
  hook_attributes: z.strictObject({
    url: z.string().min(1),
    active: z.boolean(),
  }),
  /** Where GitHub sends the browser with the code. */
  redirect_url: z.string().min(1),
  /** Where GitHub sends the browser after an installation. */
  setup_url: z.string().min(1),
  setup_on_update: z.literal(true),
  request_oauth_on_install: z.literal(false),
  default_permissions: z.strictObject({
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

/** Path GitHub sends the browser to with the code of a new App (`GET`, `?code=&state=`). */
export const GITHUB_APP_CALLBACK_PATH = `${GIT_HOSTS_API_PATH}/github/callback`;

/** Path of the start of a GitHub App creation (`POST`, {@link StartGitHubAppRequestSchema}). */
export const GITHUB_APP_MANIFEST_PATH = `${GIT_HOSTS_API_PATH}/github/manifest`;

/**
 * Path GitHub sends the browser to after an installation of a connection's
 * App, or a change of one (the manifest's `setup_url`; `GET`,
 * `?installation_id=&setup_action=`).
 *
 * @param connectionId - Connection id, reserved when the flow started.
 * @returns The path, for example `/api/git-hosts/github/<id>/setup`.
 * @throws ZodError when the id is not a UUID.
 */
export function gitHubAppSetupPath(connectionId: string): string {
  return `${GIT_HOSTS_API_PATH}/github/${IdSchema.parse(connectionId)}/setup`;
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
 * Every URL is on the server's public origin. The webhook is active only for
 * an `https` origin: GitHub cannot deliver to a server reached on plain
 * `http` (a local install), which then polls, as without a webhook secret.
 * The manifest asks {@link GITHUB_APP_PERMISSIONS} and
 * {@link GITHUB_APP_EVENTS}, never more, and is not public.
 *
 * @param input - `name`: the App's name; `publicOrigin`: the server's
 *   origin, without a trailing slash; `connectionId`: the id reserved for
 *   the connection, in the setup and webhook URLs.
 * @returns The manifest, valid for {@link GitHubAppManifestSchema}.
 * @throws ZodError when the connection id is not a UUID.
 */
export function buildGitHubAppManifest(input: {
  name: string;
  publicOrigin: string;
  connectionId: string;
}): GitHubAppManifest {
  const origin = input.publicOrigin.replace(/\/+$/, '');
  const host = URL.parse(origin)?.host ?? origin;
  return {
    name: input.name.slice(0, MAX_GITHUB_APP_NAME_LENGTH),
    url: origin,
    description: `Lets ${APP_DISPLAY_NAME} at ${host} clone, push and open pull requests.`.slice(
      0,
      MAX_GITHUB_APP_DESCRIPTION_LENGTH,
    ),
    public: false,
    hook_attributes: {
      url: `${origin}${gitHubAppWebhookPath(input.connectionId)}`,
      active: origin.startsWith('https:'),
    },
    redirect_url: `${origin}${GITHUB_APP_CALLBACK_PATH}`,
    setup_url: `${origin}${gitHubAppSetupPath(input.connectionId)}`,
    setup_on_update: true,
    request_oauth_on_install: false,
    default_permissions: { ...GITHUB_APP_PERMISSIONS },
    default_events: [...GITHUB_APP_EVENTS],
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
 * Schema of the answer of `POST /api/git-hosts/github/manifest`: what the
 * browser posts to GitHub.
 */
export const GitHubManifestStartSchema = z.object({
  /** Id reserved for the connection; its row exists once GitHub sent the code back. */
  connectionId: IdSchema,
  /** The form's action ({@link gitHubAppManifestPostUrl}), state included. */
  postUrl: z.string().min(1),
  /** The form's `manifest` field, to send as JSON text. */
  manifest: GitHubAppManifestSchema,
  /** The flow's state, also in `postUrl`. */
  state: GitHostStateSchema,
  /** When the state expires ({@link GITHUB_MANIFEST_STATE_TTL_MS}). */
  expiresAt: TimestampSchema,
});

/** Answer of `POST /api/git-hosts/github/manifest`. */
export type GitHubManifestStart = z.infer<typeof GitHubManifestStartSchema>;

/** Schema of the query GitHub sends with the code of a new App. */
export const GitHubAppCallbackQuerySchema = z.object({
  /** The temporary code, valid one hour, exchanged once. */
  code: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/, 'Invalid code'),
  state: GitHostStateSchema,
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
  installation_id: HostNumericIdSchema.optional().catch(undefined),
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
 * creating the single-project tokens of sandboxes need it, and it covers
 * reading the user (`GET /user`). The server never uses this token for git,
 * so `read_repository` and `write_repository` are not asked. An application
 * created with more scopes still works: an authorization may ask fewer.
 */
export const GITLAB_OAUTH_SCOPES = ['api'] as const;

/** Path GitLab sends the browser to with the code (`GET`), the redirect URI of the application. */
export const GITLAB_OAUTH_CALLBACK_PATH = `${GIT_HOSTS_API_PATH}/gitlab/callback`;

/** Path that registers a GitLab OAuth application (`POST`, {@link RegisterGitLabRequestSchema}). */
export const GITLAB_CONNECTIONS_PATH = `${GIT_HOSTS_API_PATH}/gitlab`;

/**
 * Path that starts the authorization of a GitLab connection (`POST`,
 * answered with {@link GitLabAuthorizationStartSchema}).
 *
 * @param connectionId - Connection id.
 * @returns The path, for example `/api/git-hosts/gitlab/<id>/authorize`.
 * @throws ZodError when the id is not a UUID.
 */
export function gitLabAuthorizePath(connectionId: string): string {
  return `${GITLAB_CONNECTIONS_PATH}/${IdSchema.parse(connectionId)}/authorize`;
}

/** Refresh a GitLab access token when it has less than this left, in milliseconds. */
export const GITLAB_TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

/** Longest GitLab application id or secret, in characters. */
export const MAX_GITLAB_APPLICATION_FIELD_LENGTH = 1024;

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
  .max(MAX_GITLAB_APPLICATION_FIELD_LENGTH)
  .refine(isPrintableToken, 'Secret must not contain spaces or control characters');

/**
 * Schema of `POST /api/git-hosts/gitlab`: register a GitLab OAuth
 * application. Answered 201 with the connection, `pending_authorization`;
 * the browser then starts the authorization ({@link gitLabAuthorizePath}).
 *
 * @remarks
 * The application is created on GitLab by the admin with the redirect URI
 * and scopes of {@link GitHostOptionsSchema}. `secret` is write-only.
 * `displayName` defaults to the host of the base URL.
 */
export const RegisterGitLabRequestSchema = z.object({
  baseUrl: GitHostBaseUrlSchema.default(GITLAB_COM_BASE_URL),
  applicationId: GitLabApplicationIdSchema,
  secret: GitLabApplicationSecretSchema,
  displayName: GitHostDisplayNameSchema.nullish().transform(orNull),
});

/** Body of `POST /api/git-hosts/gitlab`. */
export type RegisterGitLabRequest = z.input<typeof RegisterGitLabRequestSchema>;

/**
 * Builds the authorization URL of a GitLab connection.
 *
 * @param input - `baseUrl` of the GitLab, the `applicationId`, the
 *   `redirectUri` registered in the application, the flow's `state`, and the
 *   PKCE `codeChallenge` (base64url SHA-256 of the verifier the server keeps).
 * @returns `<baseUrl>/oauth/authorize?…` with `response_type=code`, the
 *   scopes of {@link GITLAB_OAUTH_SCOPES} and `code_challenge_method=S256`.
 */
export function gitLabAuthorizeUrl(input: {
  baseUrl: string;
  applicationId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
}): string {
  const params = new URLSearchParams({
    client_id: input.applicationId,
    redirect_uri: input.redirectUri,
    response_type: 'code',
    state: input.state,
    scope: GITLAB_OAUTH_SCOPES.join(' '),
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
  state: GitHostStateSchema,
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
export interface GitHostRepository {
  /** Account or namespace path; GitLab's nested groups keep their `/`. */
  owner: string;
  /** Repository (project) name. */
  name: string;
}

/**
 * Names the repository a URL designates on a host, without asking it.
 *
 * @remarks
 * The URL must be `https` (or `http` to a loopback host, as base URLs may
 * be), on exactly `webHost` (no subdomain, no other port), without
 * credentials, query or fragment; a trailing `/` and `.git` are dropped.
 * GitHub: `owner/name`, each of letters, digits, `.`, `_` and `-`, not `.`
 * or `..`. GitLab: one or more namespaces then the project (at most
 * 20 groups, GitLab's limit), each segment starting with a
 * letter, a digit or `_`, then letters, digits, `.`, `_` and `-` (so never
 * `-`, which GitLab keeps for its own pages).
 *
 * @param kind - Kind of the host.
 * @param webHost - Host of its repository URLs ({@link gitHostWebHost}).
 * @param repoUrl - Repository URL.
 * @returns The repository, or null when the URL is not one of that host.
 */
export function gitHostRepositoryOf(
  kind: GitHost,
  webHost: string,
  repoUrl: string,
): GitHostRepository | null {
  const url = URL.parse(repoUrl);
  if (url === null || url.host.toLowerCase() !== webHost.toLowerCase()) return null;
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
  if (kind === 'github') {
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

/** What {@link selectGitHostConnection} knows of a connection. */
export interface GitHostCandidate {
  /** Connection id. */
  id: string;
  /** Kind of the host. */
  kind: GitHost;
  /** Where the connection comes from. */
  source: GitHostConnectionSource;
  /** Host of its repository URLs ({@link gitHostWebHost}). */
  webHost: string;
  /** Creation time (ISO 8601); the environment's connection uses the server's start. */
  createdAt: string;
  /**
   * Accounts whose repositories it reaches, compared without case: the
   * accounts of a GitHub App's installations (suspended ones left out).
   * Null when it reaches whatever its user can (GitLab).
   */
  accounts: readonly string[] | null;
}

/** A repository and the connection that serves it, from {@link selectGitHostConnection}. */
export interface GitHostMatch<T extends GitHostCandidate> {
  /** The connection. */
  connection: T;
  /** The repository on its host. */
  repository: GitHostRepository;
}

/**
 * Chooses the connection that serves a repository URL.
 *
 * @remarks
 * Replaces the `ORCH_GITHUB_HOST`-only rule, and stays a security boundary:
 * git sends a credential to the host of the URL it asked about, so a
 * connection only ever serves URLs on its own host
 * ({@link gitHostRepositoryOf}). Among the connections of that host:
 * 1. one whose installations cover the repository's owner (or a GitLab
 *    connection, which covers what its user reaches) before one that does
 *    not;
 * 2. then a connection of the settings before the environment's one: the
 *    `ORCH_GITHUB_*` App is the fallback;
 * 3. then the oldest, then the smallest id, so the choice never depends on
 *    the order of the list.
 *
 * A host's connection that covers nothing (an App installed nowhere) is
 * still chosen when it is the only one: its operations then fail with
 * `repository_unavailable`, which says more than `not_configured`. Null,
 * that is `not_configured`, only when no connection is on that host.
 *
 * @param repoUrl - Repository URL of the project or session.
 * @param candidates - Every connection of the server, any status.
 * @returns The connection and the repository, or null.
 */
export function selectGitHostConnection<T extends GitHostCandidate>(
  repoUrl: string,
  candidates: readonly T[],
): GitHostMatch<T> | null {
  const matches = candidates.flatMap((connection) => {
    const repository = gitHostRepositoryOf(connection.kind, connection.webHost, repoUrl);
    if (repository === null) return [];
    const owner = repository.owner.toLowerCase();
    const covers =
      connection.accounts === null ||
      connection.accounts.some((account) => account.toLowerCase() === owner);
    return [{ connection, repository, covers }];
  });
  matches.sort(
    (a, b) =>
      Number(b.covers) - Number(a.covers) ||
      Number(a.connection.source === 'environment') -
        Number(b.connection.source === 'environment') ||
      Date.parse(a.connection.createdAt) - Date.parse(b.connection.createdAt) ||
      (a.connection.id < b.connection.id ? -1 : a.connection.id > b.connection.id ? 1 : 0),
  );
  const best = matches[0];
  return best === undefined ? null : { connection: best.connection, repository: best.repository };
}

/**
 * Schema of the connection that serves a project's repository
 * (`Project.gitHost`), as {@link selectGitHostConnection} chose it when the
 * project was read.
 */
export const ProjectGitHostSchema = z.object({
  connectionId: IdSchema,
  kind: GitHostSchema,
  displayName: z.string(),
  status: GitHostConnectionStatusSchema,
});

/** The connection that serves a project's repository. */
export type ProjectGitHost = z.infer<typeof ProjectGitHostSchema>;
