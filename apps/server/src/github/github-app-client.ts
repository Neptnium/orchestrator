import type { KeyObject } from 'node:crypto';
import { z } from 'zod';
import { GitHostError } from '../git-host/git-host-provider.js';
import { createAppJwt } from './github-app-jwt.js';
import {
  GITHUB_ANONYMOUS_AUTH,
  type GitHubAuth,
  GitHubHttp,
  type GitHubHttpOptions,
} from './github-http.js';
import { AccessTokenSchema, parseGitHub } from './github-schemas.js';

/*
 * The App-level calls of a GitHub App, beside the repository operations of
 * `GitHubGitHostProvider`: what the App is, where it is installed and which
 * repositories each installation selected (for coverage), and the one-time
 * conversion of a manifest's code into a new App (docs/protocol.md,
 * "GitHub: one-click App").
 */

/** Most selected repositories kept per installation; beyond, the selection is unknown. */
export const MAX_INSTALLATION_REPOSITORIES = 1000;

/** How long GitHub accepts a manifest's code, in milliseconds. */
const MANIFEST_CODE_TTL_MS = 60 * 60 * 1000;

/** Items asked per page: GitHub's maximum. */
const PAGE_SIZE = 100;

/** `GET /app`: the App itself. */
const AppSchema = z.object({
  id: z.number().int().positive(),
  slug: z.string().min(1).nullish(),
  name: z.string().min(1).nullish(),
  owner: z.object({ login: z.string().min(1) }).nullish(),
  html_url: z.string().nullish(),
});

/** One element of `GET /app/installations`. */
const AppInstallationSchema = z.object({
  id: z.number().int().positive(),
  account: z.object({ login: z.string().min(1), type: z.string().optional() }).nullish(),
  repository_selection: z.string().optional(),
  suspended_at: z.string().nullish(),
  html_url: z.string().nullish(),
});

/** A page of `GET /installation/repositories`. */
const InstallationRepositoriesSchema = z.object({
  total_count: z.number().int().nonnegative(),
  repositories: z.array(z.object({ name: z.string().min(1) })),
});

/** `POST /app-manifests/{code}/conversions`: the new App and its secrets. */
const ConversionSchema = z.object({
  id: z.number().int().positive(),
  slug: z.string().min(1),
  name: z.string().min(1),
  owner: z.object({ login: z.string().min(1) }).nullish(),
  html_url: z.string().min(1),
  client_id: z.string().min(1).nullish(),
  client_secret: z.string().min(1).nullish(),
  webhook_secret: z.string().min(1).nullish(),
  pem: z.string().min(1),
});

/** What GitHub says about an App. */
export interface GitHubAppInfo {
  /** The App's id. */
  id: string;
  /** Its slug, or null. */
  slug: string | null;
  /** Its name, or null. */
  name: string | null;
  /** Login of the account that owns it, or null. */
  owner: string | null;
  /** Its page, or null. */
  htmlUrl: string | null;
}

/** One installation of an App. */
export interface GitHubAppInstallation {
  /** Installation id. */
  id: string;
  /** Login of the account it is installed on. */
  account: string;
  /** `organization` or `user`. */
  accountType: 'organization' | 'user';
  /** All repositories of the account, or the selected ones. */
  repositorySelection: 'all' | 'selected';
  /** True while the account suspended it. */
  suspended: boolean;
  /** Page where the account manages it, or null. */
  htmlUrl: string | null;
}

/**
 * A new App, as the conversion of a manifest's code answers it.
 *
 * @remarks
 * `privateKey`, `clientSecret` and `webhookSecret` are secrets: the client
 * registers them for redaction before it returns them.
 */
export interface GitHubAppConversion {
  /** The App's id. */
  id: string;
  slug: string;
  name: string;
  /** Login of the account that owns it, or null. */
  owner: string | null;
  /** Its page. */
  htmlUrl: string;
  /** OAuth client id, or null. */
  clientId: string | null;
  /** OAuth client secret, or null. */
  clientSecret: string | null;
  /** Webhook secret; null when the App was created without an active webhook. */
  webhookSecret: string | null;
  /** The App's private key, PEM. */
  privateKey: string;
}

/** Settings of a {@link GitHubAppClient}. */
export interface GitHubAppClientOptions {
  /** The App's id; absent for the conversion alone. */
  appId?: string;
  /** The App's private key; absent for the conversion alone. */
  privateKey?: KeyObject;
  /** REST API base URL, without a trailing slash. */
  apiUrl: string;
  /** `User-Agent` header. */
  userAgent: string;
  /** Removes known secrets from GitHub's text put in error messages. */
  redact?: (text: string) => string;
  /** Registers a secret GitHub returns (a key, a token) for redaction, before anything sees it. */
  registerSecret: (value: string, expiresAt: Date | null) => void;
  /** Transport limits and seams. */
  http?: Pick<GitHubHttpOptions, 'timeoutMs' | 'maxRetries' | 'maxRetryWaitMs' | 'sleep'>;
  /** Clock, milliseconds since the epoch (tests replace it). */
  now?: () => number;
}

/**
 * The App-level calls of one GitHub App.
 *
 * @remarks
 * Authenticated with the App's JWT, signed for each call and never stored,
 * except the installation's repository list, which needs an installation
 * token: one limited to `metadata: read`, asked for that listing alone,
 * never cached and never handed out. The conversion needs no
 * authentication.
 */
export class GitHubAppClient {
  private readonly http: GitHubHttp;
  private readonly appId: string | null;
  private readonly privateKey: KeyObject | null;
  private readonly registerSecret: (value: string, expiresAt: Date | null) => void;
  private readonly now: () => number;

  /**
   * Creates the client. No call is made until a method runs.
   *
   * @param options - App identity, API location and redaction hooks.
   */
  constructor(options: GitHubAppClientOptions) {
    this.appId = options.appId ?? null;
    this.privateKey = options.privateKey ?? null;
    this.registerSecret = options.registerSecret;
    this.now = options.now ?? Date.now;
    this.http = new GitHubHttp({
      ...options.http,
      apiUrl: options.apiUrl,
      userAgent: options.userAgent,
      redact: options.redact,
      now: options.now,
      // Answers about Apps are read once per check: nothing to revalidate.
      responseCacheChars: 0,
    });
  }

  /**
   * Reads the App (`GET /app`).
   *
   * @param signal - Aborts the call.
   * @returns The App.
   * @throws GitHostError `unauthorized` when GitHub refuses the App's JWT
   *   (the App was deleted or its key revoked), and the transport's errors.
   */
  async getApp(signal?: AbortSignal): Promise<GitHubAppInfo> {
    const answer = await this.http.request({
      method: 'GET',
      path: '/app',
      auth: this.appAuth(),
      signal,
    });
    const app = parseGitHub(AppSchema, answer.body, 'App');
    return {
      id: String(app.id),
      slug: app.slug ?? null,
      name: app.name ?? null,
      owner: app.owner?.login ?? null,
      htmlUrl: app.html_url ?? null,
    };
  }

  /**
   * Lists the App's installations (`GET /app/installations`).
   *
   * @param signal - Aborts the calls.
   * @returns The installations.
   * @throws GitHostError as {@link GitHubAppClient.getApp}.
   */
  async listInstallations(signal?: AbortSignal): Promise<GitHubAppInstallation[]> {
    const list = await this.http.requestList({
      method: 'GET',
      path: '/app/installations',
      query: { per_page: PAGE_SIZE },
      auth: this.appAuth(),
      signal,
    });
    return list.pages
      .flatMap((page) => parseGitHub(z.array(AppInstallationSchema), page, 'installation list'))
      .flatMap((installation) => {
        const login = installation.account?.login;
        if (login === undefined) return [];
        return [
          {
            id: String(installation.id),
            account: login,
            accountType:
              installation.account?.type?.toLowerCase() === 'organization'
                ? ('organization' as const)
                : ('user' as const),
            repositorySelection:
              installation.repository_selection === 'all'
                ? ('all' as const)
                : ('selected' as const),
            suspended:
              installation.suspended_at !== null && installation.suspended_at !== undefined,
            htmlUrl: installation.html_url ?? null,
          },
        ];
      });
  }

  /**
   * Lists the repositories an installation selected
   * (`GET /installation/repositories`), with a token of its own limited to
   * `metadata: read`.
   *
   * @param installationId - The installation.
   * @param signal - Aborts the calls.
   * @returns Their names, or null when there are more than
   *   {@link MAX_INSTALLATION_REPOSITORIES} (the selection is then unknown).
   * @throws GitHostError as {@link GitHubAppClient.getApp}.
   */
  async listInstallationRepositories(
    installationId: string,
    signal?: AbortSignal,
  ): Promise<string[] | null> {
    const created = await this.http.request({
      method: 'POST',
      path: `/app/installations/${encodeURIComponent(installationId)}/access_tokens`,
      body: { permissions: { metadata: 'read' } },
      auth: this.appAuth(),
      signal,
      retryTransient: true,
    });
    const token = parseGitHub(AccessTokenSchema, created.body, 'installation access token');
    const expiresAt = new Date(token.expires_at);
    this.registerSecret(token.token, Number.isNaN(expiresAt.getTime()) ? null : expiresAt);
    const auth: GitHubAuth = {
      token: token.token,
      scope: `installation:${installationId} repositories`,
      rateLimitKey: `installation:${installationId}`,
    };
    const names: string[] = [];
    for (let page = 1; ; page += 1) {
      const answer = await this.http.request({
        method: 'GET',
        path: '/installation/repositories',
        query: { per_page: PAGE_SIZE, page },
        auth,
        signal,
      });
      const body = parseGitHub(InstallationRepositoriesSchema, answer.body, 'repository list');
      if (body.total_count > MAX_INSTALLATION_REPOSITORIES) return null;
      names.push(...body.repositories.map((repository) => repository.name));
      if (body.repositories.length < PAGE_SIZE || names.length >= body.total_count) return names;
      if (page * PAGE_SIZE >= MAX_INSTALLATION_REPOSITORIES) return null;
    }
  }

  /**
   * Exchanges the code of a manifest for the new App
   * (`POST /app-manifests/{code}/conversions`, without authentication).
   *
   * @remarks
   * Every secret of the answer is registered for redaction before anything
   * else can see it. The code is valid once, for one hour: until GitHub
   * consumes it, it is a credential too. It is registered for redaction for
   * that hour before the call, and a failure's message names the path with
   * `{code}` in its place (a network failure leaves the code valid).
   *
   * @param code - The code GitHub sent back with the browser.
   * @param signal - Aborts the call.
   * @returns The App and its secrets.
   * @throws GitHostError `not_found` or `validation` when GitHub refuses the
   *   code (expired, used), and the transport's errors.
   */
  async convertManifest(code: string, signal?: AbortSignal): Promise<GitHubAppConversion> {
    // Until GitHub consumes it, the code alone exchanges for the App's key and
    // secrets: redacted for its hour, and never named in a failure.
    this.registerSecret(code, new Date(this.now() + MANIFEST_CODE_TTL_MS));
    const path = `/app-manifests/${encodeURIComponent(code)}/conversions`;
    let answer: Awaited<ReturnType<GitHubHttp['request']>>;
    try {
      answer = await this.http.request({
        method: 'POST',
        path,
        auth: GITHUB_ANONYMOUS_AUTH,
        signal,
        // Exchanging twice is not possible: the code is single use.
        retryTransient: false,
      });
    } catch (error) {
      if (!(error instanceof GitHostError)) throw error;
      const message = error.message
        .replaceAll(path, '/app-manifests/{code}/conversions')
        .replaceAll(encodeURIComponent(code), '{code}')
        .replaceAll(code, '{code}');
      throw new GitHostError(error.kind, message, {
        status: error.status,
        retryAt: error.retryAt,
        notInstalled: error.notInstalled,
      });
    }
    const record = z.record(z.string(), z.unknown()).safeParse(answer.body);
    if (record.success) {
      // First of all, whatever the rest of the answer looks like.
      for (const field of ['pem', 'client_secret', 'webhook_secret']) {
        const value = record.data[field];
        if (typeof value === 'string' && value !== '') this.registerSecret(value, null);
      }
    }
    const app = parseGitHub(ConversionSchema, answer.body, 'App conversion');
    return {
      id: String(app.id),
      slug: app.slug,
      name: app.name,
      owner: app.owner?.login ?? null,
      htmlUrl: app.html_url,
      clientId: app.client_id ?? null,
      clientSecret: app.client_secret ?? null,
      webhookSecret: app.webhook_secret ?? null,
      privateKey: app.pem,
    };
  }

  /**
   * Returns the credential of an App-level call, with a newly signed JWT.
   *
   * @returns The credential.
   * @throws GitHostError `unauthorized` when the client has no App identity.
   */
  private appAuth(): GitHubAuth {
    if (this.appId === null || this.privateKey === null) {
      throw new GitHostError('unauthorized', 'No GitHub App identity for this call');
    }
    return {
      token: createAppJwt(this.appId, this.privateKey, this.now()),
      scope: 'app',
      rateLimitKey: 'app',
    };
  }
}
