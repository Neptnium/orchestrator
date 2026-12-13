import type { KeyObject } from 'node:crypto';
import { GitHostError, type RepositoryRef } from '../git-host/git-host-provider.js';
import { createAppJwt } from './github-app-jwt.js';
import type { GitHubAuth, GitHubHttp, GitHubLogger } from './github-http.js';
import {
  AccessTokenSchema,
  InstallationSchema,
  parseGitHub,
  RepositoryIdSchema,
} from './github-schemas.js';

/** A repository permission of a GitHub App, as the REST API spells it. */
export type GitHubPermissionName =
  | 'administration'
  | 'metadata'
  | 'contents'
  | 'issues'
  | 'pull_requests'
  | 'checks'
  | 'statuses'
  | 'actions'
  | 'workflows';

/** Permissions of an installation access token. */
export type GitHubPermissions = Readonly<Partial<Record<GitHubPermissionName, 'read' | 'write'>>>;

/**
 * What an installation access token looks like, for redaction that does not
 * depend on the server remembering the token (see `SecretFormat`).
 *
 * @remarks
 * Every installation token starts with `ghs_`. GitHub has issued two forms
 * and tells integrators to treat tokens as opaque and not to assume a
 * length:
 * - 40 characters: `ghs_` and 36 letters and digits;
 * - since 2026, by default: `ghs_<app id>_<JWT>`, about 520 characters, with
 *   the `_`, `-` and `.` of a JWT.
 *
 * So the format is the prefix followed by a run of token characters of any
 * length from 20, not one of the two forms: a rule written for the 40
 * character form would let every token of today through. A final `.` is
 * left out of the match: it ends a sentence more often than a token.
 * `partialTail` is the prefix and whatever follows it up to the end of a
 * text.
 */
export const GITHUB_INSTALLATION_TOKEN_FORMAT = {
  pattern: /ghs_[A-Za-z0-9_.-]{19,}[A-Za-z0-9_-]/g,
  partialTail: /ghs_[A-Za-z0-9_.-]*$/,
} as const;

/**
 * How long before its expiry a cached token stops being handed out.
 *
 * @remarks
 * Whoever receives a token must be able to finish what it starts with it (a
 * git push, a few API calls). GitHub tokens last one hour.
 */
export const DEFAULT_TOKEN_RENEWAL_MARGIN_MS = 5 * 60 * 1000;

/** An installation access token valid for one repository. */
export interface InstallationToken {
  /** The token. Secret. */
  token: string;
  /** When GitHub stops accepting it. */
  expiresAt: Date;
  /** Installation it belongs to. */
  installationId: number;
  /** The one repository it can access, as GitHub named it when the token was issued. */
  repository: RepositoryRef;
  /** GitHub's id of that repository: what the token is really bound to, whatever its name. */
  repositoryId: number;
  /** The permissions it was requested with (GitHub adds `metadata: read`). */
  permissions: GitHubPermissions;
  /** Credential for {@link GitHubHttp} calls made with it. */
  auth: GitHubAuth;
}

/** Settings of {@link GitHubInstallationTokens}. */
export interface GitHubInstallationTokensOptions {
  /** App id (or client id). */
  appId: string;
  /** The App's private key. */
  privateKey: KeyObject;
  /** Transport. */
  http: GitHubHttp;
  /** Logger. Lines name the repository and the permissions, never a token. */
  logger?: GitHubLogger;
  /** Called with every new token before anything else can see it (central redaction). */
  registerSecret?: (token: string, expiresAt: Date) => void;
  /** See {@link DEFAULT_TOKEN_RENEWAL_MARGIN_MS}. */
  renewalMarginMs?: number;
  /** Clock, milliseconds since the epoch (tests replace it). */
  now?: () => number;
}

/** Options of {@link GitHubInstallationTokens.get}. */
export interface InstallationTokenOptions {
  /** Checks the canonical repository selected for an exclusive token. */
  authorizeRepository?: (repository: RepositoryRef) => void;
  /** Drops the cached token and issues a new one. */
  fresh?: boolean;
  /**
   * Issues a token for this caller alone: the cache is neither read nor
   * written, and the request does not join one in flight, so two callers
   * never receive the same token. For a token that leaves the server to one
   * consumer (a sandbox). `fresh` and `verifyRepository` add nothing: the
   * token is new, and bound to the repository the name designates now.
   */
  exclusive?: boolean;
  /**
   * Before a cached token is returned, asks GitHub whether the name still
   * designates the repository the token was issued for, and issues a new one
   * when it does not. For a token that is handed to someone else: a
   * repository can be renamed and its name taken by another one while the
   * token is cached. One request, free when nothing changed (a 304).
   */
  verifyRepository?: boolean;
  /** Stops waiting. The request to GitHub itself continues, for other waiters and the cache. */
  signal?: AbortSignal;
}

/**
 * Issues installation access tokens of a GitHub App, each limited to one
 * repository and to the permissions the caller names.
 *
 * @remarks
 * Flow: App JWT, then the installation of the repository
 * (`GET /repos/{owner}/{repo}/installation`), then
 * `POST /app/installations/{id}/access_tokens` with `repositories: [name]`
 * and the `permissions` asked. The answer is checked before the token is
 * returned: exactly that repository, exactly those permissions (plus the
 * `metadata: read` GitHub always adds). A broader token is refused, never
 * handed out.
 *
 * Tokens are cached in memory per repository and permission set until
 * {@link DEFAULT_TOKEN_RENEWAL_MARGIN_MS} before their expiry, and concurrent
 * requests for the same one share a single call. The cache holds nothing that
 * cannot be issued again: after a restart the next request asks GitHub.
 * That sharing is for the calls the server makes itself. A token handed to
 * a sandbox is asked with {@link InstallationTokenOptions.exclusive}: it is
 * never cached and never shared, so each sandbox holds a token of its own.
 *
 * The cache is looked up by name, but GitHub binds a token to a repository
 * id. The two can come apart: a repository is renamed and another takes its
 * name. A call the server makes itself with a stale token is then refused by
 * GitHub (the name leads to a repository the token cannot access), and the
 * caller settles it with {@link GitHubInstallationTokens.matches}. A token
 * that leaves the server must be checked first, see
 * {@link InstallationTokenOptions.verifyRepository}.
 */
export class GitHubInstallationTokens {
  private readonly appId: string;
  private readonly privateKey: KeyObject;
  private readonly http: GitHubHttp;
  private readonly logger: GitHubLogger | undefined;
  private readonly registerSecret: (token: string, expiresAt: Date) => void;
  private readonly renewalMarginMs: number;
  private readonly now: () => number;

  private readonly cache = new Map<string, InstallationToken>();
  private readonly pending = new Map<string, Promise<InstallationToken>>();

  /**
   * Creates the token issuer.
   *
   * @param options - App identity, transport and test seams.
   */
  constructor(options: GitHubInstallationTokensOptions) {
    this.appId = options.appId;
    this.privateKey = options.privateKey;
    this.http = options.http;
    this.logger = options.logger;
    this.registerSecret = options.registerSecret ?? (() => undefined);
    this.renewalMarginMs = options.renewalMarginMs ?? DEFAULT_TOKEN_RENEWAL_MARGIN_MS;
    this.now = options.now ?? Date.now;
  }

  /**
   * Returns a token for one repository and one permission set.
   *
   * @param repository - The repository; owner and name already validated.
   * @param permissions - Permissions of the token; at least one.
   * @param options - Cache bypass, exclusivity, identity check and abort signal.
   * @returns A token valid for at least the renewal margin.
   * @throws GitHostError `validation` without permissions; `not_found` when
   *   the App is not installed on the repository; `forbidden` when the
   *   installation lacks a permission (`validation` when only GitHub's
   *   refusal says so, on a host that does not list an installation's
   *   permissions); `server` when GitHub issues a token whose scope differs
   *   from the request; and the transport's errors.
   */
  async get(
    repository: RepositoryRef,
    permissions: GitHubPermissions,
    options: InstallationTokenOptions = {},
  ): Promise<InstallationToken> {
    // Only what is really asked, in one order: `{ checks: undefined }` asks nothing
    // (the type of `Object.entries` hides that a property can be present and unset).
    const entries: [string, 'read' | 'write' | undefined][] = Object.entries(permissions);
    const asked = entries
      .filter(([, level]) => level !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    if (asked.length === 0) {
      // Without `permissions` GitHub grants everything the installation has.
      throw new GitHostError('validation', 'A repository token needs at least one permission');
    }
    const requested = Object.fromEntries(asked) as GitHubPermissions;
    const fullName = `${repository.owner}/${repository.name}`.toLowerCase();
    const scope = `${fullName} ${asked.map(([name, level]) => `${name}=${level}`).join(',')}`;
    const now = this.now();
    for (const [key, cached] of this.cache) {
      if (cached.expiresAt.getTime() <= now) this.cache.delete(key);
    }
    if (options.exclusive === true) {
      // Before anything shared is touched: not the cached token, not the
      // request in flight, and what the server itself uses stays cached.
      return waitUnlessAborted(
        this.issue(repository, requested, scope, false, options.authorizeRepository),
        options.signal,
      );
    }
    if (options.fresh === true) this.cache.delete(scope);
    const cached = this.cache.get(scope);
    if (cached !== undefined && cached.expiresAt.getTime() - now > this.renewalMarginMs) {
      if (options.verifyRepository !== true) return cached;
      if (await this.matches(repository, cached, options.signal)) return cached;
    }
    let pending = this.pending.get(scope);
    if (pending === undefined) {
      pending = this.issue(repository, requested, scope, true).finally(() => {
        this.pending.delete(scope);
      });
      this.pending.set(scope, pending);
    }
    return waitUnlessAborted(pending, options.signal);
  }

  /**
   * Forgets a cached token that GitHub rejected (revoked, or expired early),
   * so the next {@link GitHubInstallationTokens.get} issues a new one.
   *
   * @param token - The rejected token.
   */
  invalidate(token: string): void {
    for (const [key, cached] of this.cache) {
      if (cached.token === token) this.cache.delete(key);
    }
  }

  /**
   * Asks GitHub, with the token itself, whether a name still designates the
   * repository the token was issued for. When it does not, the token and
   * every other cached token of that repository under that name are
   * forgotten: they are all bound to the repository that had the name
   * before, and the next {@link GitHubInstallationTokens.get} issues new ones.
   *
   * @param repository - The name a token was asked for.
   * @param token - The token that was issued for it.
   * @param signal - Aborts the request.
   * @returns False when the name now leads to another repository or to none
   *   the token can access, or when GitHub rejects the token: a new token
   *   settles each of these.
   * @throws GitHostError when the check itself fails (network, rate limit,
   *   5xx): what the name designates is then unknown.
   */
  async matches(
    repository: RepositoryRef,
    token: InstallationToken,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (await this.stillDesignates(repository, token, signal)) return true;
    const name = `${repository.owner}/${repository.name} `.toLowerCase();
    for (const [key, cached] of this.cache) {
      if (key.startsWith(name) && cached.repositoryId === token.repositoryId) {
        this.cache.delete(key);
      }
    }
    return false;
  }

  private async stillDesignates(
    repository: RepositoryRef,
    token: InstallationToken,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    try {
      const found = await this.http.request({
        method: 'GET',
        path: `/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}`,
        auth: token.auth,
        signal,
      });
      return parseGitHub(RepositoryIdSchema, found.body, 'repository').id === token.repositoryId;
    } catch (error) {
      if (
        error instanceof GitHostError &&
        (error.kind === 'not_found' || error.kind === 'unauthorized')
      ) {
        return false;
      }
      throw error;
    }
  }

  /**
   * Asks GitHub for a new token and checks its scope.
   *
   * @param repository - The repository.
   * @param permissions - Permissions of the token, only those really asked.
   * @param scope - Cache key of the repository and permission set.
   * @param remember - Whether to keep the token in the cache; false for an
   *   exclusive token, which nobody else may receive.
   * @param authorizeRepository - Optional canonical check for the credential handoff.
   * @returns The token.
   */
  private async issue(
    repository: RepositoryRef,
    permissions: GitHubPermissions,
    scope: string,
    remember: boolean,
    authorizeRepository?: (repository: RepositoryRef) => void,
  ): Promise<InstallationToken> {
    const path = `/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}`;
    let found: Awaited<ReturnType<GitHubHttp['request']>>;
    try {
      found = await this.http.request({
        method: 'GET',
        path: `${path}/installation`,
        auth: this.appAuth(),
      });
    } catch (error) {
      // GitHub's own way of saying the App is not installed on the repository:
      // the one failure after which another App of the same host may be tried.
      if (error instanceof GitHostError && error.kind === 'not_found') {
        throw new GitHostError('not_found', error.message, {
          status: error.status,
          notInstalled: true,
        });
      }
      throw error;
    }
    const installation = parseGitHub(InstallationSchema, found.body, 'installation');
    const lacking = lackingPermission(permissions, installation.permissions);
    if (lacking !== null) {
      // Said by the installation itself, so it is reported as what it is
      // and not as the invalid request GitHub would answer (422).
      throw new GitHostError(
        'forbidden',
        `The GitHub App installation on ${repository.owner}/${repository.name} lacks the permission ${lacking}`,
      );
    }
    const resolved = new URL(found.url).pathname;
    const named = /\/repos\/([^/]+)\/([^/]+)\/installation$/.exec(resolved);
    const byId = /\/repositories\/(\d+)\/installation$/.exec(resolved)?.[1];
    const canonical =
      named?.[1] !== undefined && named[2] !== undefined
        ? { owner: decodeURIComponent(named[1]), name: decodeURIComponent(named[2]) }
        : repository;
    if (repository.id !== undefined && byId !== undefined && byId !== repository.id) {
      throw new GitHostError('not_configured', 'The repository changed before credential issuance');
    }
    authorizeRepository?.(canonical);
    const created = await this.http.request({
      method: 'POST',
      path: `/app/installations/${installation.id}/access_tokens`,
      body: {
        ...(byId === undefined
          ? { repositories: [canonical.name] }
          : { repository_ids: [Number(byId)] }),
        permissions,
      },
      auth: this.appAuth(),
      // Creating a second token is harmless: the unused one expires.
      retryTransient: true,
    });
    const answer = parseGitHub(AccessTokenSchema, created.body, 'installation access token');
    const expiresAt = new Date(answer.expires_at);
    const expiry = expiresAt.getTime();
    // First of all, so nothing below can leak it through a log line or an error.
    this.registerSecret(answer.token, Number.isNaN(expiry) ? new Date(this.now()) : expiresAt);

    const what = `repository ${canonical.owner}/${canonical.name}`;
    if (Number.isNaN(expiry) || expiry <= this.now()) {
      throw new GitHostError('server', `GitHub issued an already expired token for ${what}`);
    }
    const [only, ...others] = answer.repositories ?? [];
    const sameRepository =
      only !== undefined &&
      others.length === 0 &&
      (byId === undefined
        ? only.name.toLowerCase() === canonical.name.toLowerCase() &&
          (only.full_name === undefined ||
            only.full_name.toLowerCase() === `${canonical.owner}/${canonical.name}`.toLowerCase())
        : String(only.id) === byId && only.full_name !== undefined);
    if (!sameRepository) {
      throw new GitHostError('server', `GitHub issued a token that is not limited to ${what}`);
    }
    if (!samePermissions(permissions, answer.permissions ?? {})) {
      throw new GitHostError(
        'server',
        `GitHub issued a token for ${what} whose permissions differ from the request`,
      );
    }

    const [owner, name] = only.full_name?.split('/') ?? [];
    const resolvedRepository = { owner: owner ?? canonical.owner, name: name ?? only.name };
    authorizeRepository?.(resolvedRepository);
    const token: InstallationToken = {
      token: answer.token,
      expiresAt,
      installationId: installation.id,
      repository: resolvedRepository,
      repositoryId: only.id,
      permissions,
      auth: {
        token: answer.token,
        scope: `installation:${installation.id} ${scope}`,
        rateLimitKey: `installation:${installation.id}`,
      },
    };
    if (remember) this.cache.set(scope, token);
    this.logger?.info('github installation token issued', {
      repository: `${token.repository.owner}/${token.repository.name}`,
      installationId: installation.id,
      permissions: scope.slice(scope.indexOf(' ') + 1),
      expiresAt: expiresAt.toISOString(),
      exclusive: !remember,
    });
    return token;
  }

  /**
   * Returns the credential of an App-level call, with a newly signed JWT.
   *
   * @returns The credential.
   */
  private appAuth(): GitHubAuth {
    return {
      token: createAppJwt(this.appId, this.privateKey, this.now()),
      scope: 'app',
      rateLimitKey: 'app',
    };
  }
}

/**
 * Finds a requested permission the installation was not granted.
 *
 * @param requested - Permissions asked for a token.
 * @param granted - The installation's permissions, as GitHub lists them;
 *   undefined when the answer does not list them.
 * @returns The first missing permission (`name: level`), or null when every
 *   one is granted or when the installation's permissions are not known
 *   (GitHub then decides, and refuses the token request itself).
 */
function lackingPermission(
  requested: GitHubPermissions,
  granted: Record<string, string> | undefined,
): string | null {
  if (granted === undefined) return null;
  for (const [name, level] of Object.entries(requested)) {
    // GitHub grants `metadata: read` to every installation and every token.
    if (name === 'metadata' && level === 'read') continue;
    const has = granted[name];
    if (has !== 'write' && !(has === 'read' && level === 'read')) return `${name}: ${level}`;
  }
  return null;
}

/**
 * Tells whether the permissions GitHub granted are the ones requested.
 *
 * @param requested - Permissions asked.
 * @param granted - Permissions in GitHub's answer.
 * @returns True when they match, ignoring the `metadata: read` GitHub adds to every token.
 */
function samePermissions(requested: GitHubPermissions, granted: Record<string, string>): boolean {
  const asked = requested as Readonly<Record<string, string | undefined>>;
  for (const [name, level] of Object.entries(granted)) {
    if (asked[name] !== level && !(name === 'metadata' && level === 'read')) return false;
  }
  return Object.entries(asked).every(([name, level]) => granted[name] === level);
}

/**
 * Waits for a shared promise, giving up when the caller's signal aborts.
 *
 * @param promise - The shared work.
 * @param signal - The caller's signal.
 * @returns The promise's value.
 * @throws GitHostError `transport` when the signal aborts first.
 */
function waitUnlessAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  const aborted = (): GitHostError =>
    new GitHostError('transport', 'GitHub installation token: aborted by the caller');
  if (signal.aborted) {
    // The shared work goes on for other waiters; its failure is theirs to see.
    void promise.catch(() => undefined);
    return Promise.reject(aborted());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(aborted());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    void promise.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', onAbort);
    });
  });
}
