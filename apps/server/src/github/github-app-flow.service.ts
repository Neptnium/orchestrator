import { mayManageSourceControl } from '../organizations/organization-access.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  APP_SLUG,
  buildGitHubAppManifest as buildManifest,
  defaultGitHubAppName,
  GITHUB_MANIFEST_STATE_TTL_MS,
  type GitHubAppManifest,
  GitHubAppCallbackQuerySchema,
  gitHubApiUrl,
  gitHubAppInstallUrl,
  gitHubAppManifestPostUrl,
  GitHubAppSetupQuerySchema,
  type GitHubManifestStart,
  IdSchema,
  MAX_SOURCE_CONTROL_CONNECTIONS,
  type Me,
  type SourceControlCallbackErrorCode,
  type SourceControlRedirectQuery,
  sourceControlSettingsUrl,
} from '@app/protocol';
import { sql } from 'kysely';
import {
  type AuditOrigin,
  ANONYMOUS_ACTOR,
  repeatableRefusal,
  userActor,
} from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db } from '../db/database.js';
import { GitHostError } from '../git-host/git-host-provider.js';
import { parseWebhookUrl } from '../webhooks/webhook-transport.js';
import {
  countActiveConnections,
  lockSourceControlConnections,
} from '../source-control/source-control-limits.js';
import { SourceControlRegistry } from '../source-control/source-control-registry.js';
import {
  EncryptionKeyMissingError,
  SourceControlSecrets,
} from '../source-control/source-control-secrets.js';
import {
  consumeSourceControlState,
  createSourceControlState,
  hashSourceControlState,
  SourceControlStateLimitError,
} from '../source-control/source-control-states.js';
import { sourceControlError } from '../source-control/source-control.service.js';
import { GitHubAppClient, type GitHubAppConversion } from './github-app-client.js';
import {
  GITHUB_CLIENT_SECRET,
  GITHUB_PRIVATE_KEY_SECRET,
  GITHUB_WEBHOOK_SECRET,
  gitHubCapabilities,
  gitHubDetails,
  GitHubSourceControlKit,
} from './github-source-control-kit.js';

/** Path of the page that posts a manifest to GitHub (`GET`, `?state=`). */
export const GITHUB_APP_MANIFEST_FORM_PATH = '/api/source-control/github/manifest/form';

/**
 * Builds a GitHub App manifest without webhook settings for local origins.
 *
 * @param input - App name, browser-facing origin and reserved connection id.
 * @returns The manifest, including the browser redirects even for local origins.
 */
export function buildGitHubAppManifest(input: {
  name: string;
  publicOrigin: string;
  connectionId: string;
}): GitHubAppManifest {
  return buildManifest({
    ...input,
    includeWebhook: parseWebhookUrl(input.publicOrigin, false) !== null,
  });
}

/** Characters of the random suffix of a default App name. */
const NAME_SUFFIX_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

/** What a browser route answers: a page, or a redirect. */
export type BrowserAnswer =
  | {
      kind: 'page';
      /** The page. */
      html: string;
      /** Its own Content-Security-Policy. */
      contentSecurityPolicy: string;
    }
  | {
      kind: 'redirect';
      /** Where to send the browser (`303 See Other`). */
      location: string;
    };

/**
 * Builds a random suffix for a default App name.
 *
 * @returns 8 lowercase letters and digits.
 */
function nameSuffix(): string {
  return Array.from(randomBytes(8), (byte) => NAME_SUFFIX_ALPHABET[byte % 36]).join('');
}

/**
 * Escapes text for an HTML attribute value or text node.
 *
 * @param text - Any text.
 * @returns The text with `&`, `<`, `>`, `"` and `'` escaped.
 */
function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Builds the page that posts a manifest to GitHub, and its policy.
 *
 * @remarks
 * A form with the one field GitHub reads, `manifest`, submitted at once by a
 * nonce'd inline script; without JavaScript, a button. The policy lets the
 * page do nothing else: no other script, no resource, and a form post to
 * the flow's GitHub only.
 *
 * @param input - Where to post, the manifest and the GitHub's base URL.
 * @returns The page and its Content-Security-Policy.
 */
export function manifestFormPage(input: {
  postUrl: string;
  manifest: GitHubAppManifest;
  baseUrl: string;
}): { html: string; contentSecurityPolicy: string } {
  const nonce = randomBytes(16).toString('base64');
  const html = [
    '<!doctype html>',
    '<html lang="en">',
    '<head><meta charset="utf-8"><title>Create the GitHub App</title></head>',
    '<body>',
    `<form id="manifest" method="post" action="${escapeHtml(input.postUrl)}">`,
    `<input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(input.manifest))}">`,
    '<noscript><button type="submit">Continue to GitHub</button></noscript>',
    '</form>',
    `<script nonce="${nonce}">document.getElementById('manifest').submit();</script>`,
    '</body>',
    '</html>',
  ].join('\n');
  const contentSecurityPolicy = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `form-action ${input.baseUrl}`,
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
  return { html, contentSecurityPolicy };
}

/**
 * The one-click GitHub App flow (docs/protocol.md, "GitHub: one-click App"):
 * the manifest and its state, the page that posts it to GitHub, the
 * callback that exchanges GitHub's code for the App, and the setup callback
 * after an installation.
 *
 * @remarks
 * The browser routes never answer JSON: each ends with a redirect to the
 * settings page on the public origin, with an outcome or an error. The
 * setup query is never trusted: installations are read from GitHub with the
 * App's own JWT.
 */
@Injectable()
export class GitHubAppFlowService {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(SourceControlSecrets) private readonly secretStore: SourceControlSecrets,
    @Inject(SourceControlRegistry) private readonly registry: SourceControlRegistry,
    @Inject(GitHubSourceControlKit) private readonly kit: GitHubSourceControlKit,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('github');
  }

  /**
   * Starts creating a GitHub App: reserves the connection id, stores the
   * state and the manifest, and answers what the browser posts to GitHub.
   *
   * @param user - The admin.
   * @param input - The GitHub, the account and the optional name, parsed.
   * @param publicOrigin - The server's browser-facing origin.
   * @returns `GitHubManifestStart`.
   * @throws HttpException 409 `encryption_key_missing` without a key (GitHub
   *   is never asked to create an App whose key could not be kept), 409
   *   `limit_reached` at the connection or flow limit.
   */
  async start(
    user: Me,
    input: { baseUrl: string; organization: string | null; appName: string | null },
    publicOrigin: string,
  ): Promise<GitHubManifestStart> {
    if (!this.secretStore.available) {
      throw sourceControlError(
        'encryption_key_missing',
        'The server has no ORCH_ENVIRONMENT_KEY: it cannot keep a GitHub App key',
      );
    }
    const connectionId = randomUUID();
    const manifest = buildGitHubAppManifest({
      name: input.appName ?? defaultGitHubAppName(nameSuffix()),
      publicOrigin,
      connectionId,
    });
    return this.db.transaction().execute(async (tx) => {
      await lockSourceControlConnections(tx);
      if ((await countActiveConnections(tx)) >= MAX_SOURCE_CONTROL_CONNECTIONS) {
        throw sourceControlError(
          'limit_reached',
          `At most ${String(MAX_SOURCE_CONTROL_CONNECTIONS)} source control connections`,
        );
      }
      let started: Awaited<ReturnType<typeof createSourceControlState>>;
      try {
        started = await createSourceControlState(tx, this.config.environmentKeys, {
          userId: user.id,
          provider: 'github',
          connectionId,
          baseUrl: input.baseUrl,
          organization: input.organization,
          ttlMs: GITHUB_MANIFEST_STATE_TTL_MS,
        });
      } catch (error) {
        if (error instanceof SourceControlStateLimitError) {
          throw sourceControlError('limit_reached', error.message);
        }
        throw error;
      }
      await tx
        .insertInto('github_manifest_forms')
        .values({
          state_hash: hashSourceControlState(started.state),
          manifest: JSON.stringify(manifest),
        })
        .execute();
      this.logger.info('github app creation started', {
        connectionId,
        baseUrl: input.baseUrl,
        organization: input.organization,
        name: manifest.name,
      });
      return {
        connectionId,
        postUrl: gitHubAppManifestPostUrl(input.baseUrl, input.organization, started.state),
        manifest,
        state: started.state,
        expiresAt: started.expiresAt.toISOString(),
      };
    });
  }

  /**
   * Answers the page that posts a flow's manifest to GitHub, once.
   *
   * @param user - The logged-in account, or null.
   * @param state - The state of the query, as received.
   * @param publicOrigin - The server's browser-facing origin.
   * @returns The page, or a redirect to the settings page with an error.
   */
  async form(user: Me | null, state: unknown, publicOrigin: string): Promise<BrowserAnswer> {
    const text = typeof state === 'string' ? state : '';
    if (!/^[A-Za-z0-9_-]{43}$/.test(text))
      return this.redirect(publicOrigin, { error: 'state_invalid' });
    const hash = hashSourceControlState(text);
    const found = await this.db.transaction().execute(async (tx) => {
      const row = await tx
        .selectFrom('source_control_states as s')
        .innerJoin('github_manifest_forms as f', 'f.state_hash', 's.state_hash')
        .select([
          's.user_id',
          's.provider',
          's.connection_id',
          's.base_url',
          's.organization',
          's.used_at',
          'f.manifest',
          'f.served_at',
        ])
        .select(sql<boolean>`s.expires_at <= now()`.as('expired'))
        .where('s.state_hash', '=', hash)
        .forUpdate()
        .executeTakeFirst();
      if (row?.provider !== 'github') return { error: 'state_invalid' as const };
      const connection = row.connection_id;
      if (!mayManageSourceControl(user) || user.id !== row.user_id) {
        return { error: 'admin_required' as const, connection };
      }
      if (row.used_at !== null || row.served_at !== null) {
        return { error: 'state_used' as const, connection };
      }
      if (row.expired) return { error: 'state_expired' as const, connection };
      await tx
        .updateTable('github_manifest_forms')
        .set({ served_at: sql<Date>`now()` })
        .where('state_hash', '=', hash)
        .execute();
      return { row };
    });
    if ('error' in found) {
      return this.redirect(publicOrigin, {
        error: found.error,
        ...(found.connection === undefined ? {} : { connection: found.connection }),
      });
    }
    const { row } = found;
    const page = manifestFormPage({
      postUrl: gitHubAppManifestPostUrl(row.base_url, row.organization, text),
      manifest: row.manifest as GitHubAppManifest,
      baseUrl: row.base_url,
    });
    return { kind: 'page', ...page };
  }

  /**
   * GitHub's callback with the code of the new App: consumes the state,
   * exchanges the code, stores the App sealed, and sends the browser to the
   * App's installation page.
   *
   * Every callback that names a flow is recorded in the audit log
   * (`source_control.connection_create`), refusals included.
   *
   * @param user - The logged-in account, or null.
   * @param query - The query, as received.
   * @param publicOrigin - The server's browser-facing origin.
   * @param origin - Where the request came from, for the audit log.
   * @returns A redirect: GitHub's installation page, or the settings page
   *   with an error.
   */
  async callback(
    user: Me | null,
    query: unknown,
    publicOrigin: string,
    origin: AuditOrigin | null = null,
  ): Promise<BrowserAnswer> {
    const recordCreate = (
      connectionId: string,
      result: string,
      metadata: Record<string, unknown> = {},
    ): Promise<boolean> =>
      this.audit.record({
        action: 'source_control.connection_create',
        actor: user === null ? ANONYMOUS_ACTOR : userActor(user),
        target: { kind: 'source_control_connection', id: connectionId },
        outcome:
          result === 'created' ? 'success' : result === 'admin_required' ? 'denied' : 'failure',
        origin,
        metadata: { provider: 'github', result, ...metadata },
        // A refused callback leaves its state usable: anyone holding it can repeat it.
        ...(result === 'created'
          ? {}
          : { dedupe: repeatableRefusal(origin, connectionId, result) }),
      });
    const parsed = GitHubAppCallbackQuerySchema.safeParse(query);
    const record =
      typeof query === 'object' && query !== null ? (query as Record<string, unknown>) : {};
    const outcome = await this.db.transaction().execute((tx) =>
      consumeSourceControlState(tx, this.config.environmentKeys, {
        state: typeof record.state === 'string' ? record.state : undefined,
        provider: 'github',
        userId: mayManageSourceControl(user) ? user.id : null,
      }),
    );
    if (outcome.kind !== 'ok') {
      // A state that names no flow (forged or stale) is not recorded: the route is public.
      if ('connectionId' in outcome) await recordCreate(outcome.connectionId, outcome.kind);
      return this.redirect(publicOrigin, {
        error: outcome.kind,
        ...('connectionId' in outcome ? { connection: outcome.connectionId } : {}),
      });
    }
    const flow = outcome.state;
    const connection = flow.connectionId;
    // The state is used now: a malformed code ends the flow there.
    if (!parsed.success) {
      await recordCreate(connection, 'conversion_failed');
      return this.redirect(publicOrigin, { connection, error: 'conversion_failed' });
    }
    if (!this.secretStore.available) {
      await recordCreate(connection, 'encryption_key_missing');
      return this.redirect(publicOrigin, { connection, error: 'encryption_key_missing' });
    }
    const form = await this.db
      .selectFrom('github_manifest_forms')
      .select('manifest')
      .where('state_hash', '=', hashSourceControlState(parsed.data.state))
      .executeTakeFirst();
    const manifest = form?.manifest as GitHubAppManifest | undefined;
    let app: GitHubAppConversion;
    try {
      app = await new GitHubAppClient({
        apiUrl: gitHubApiUrl(flow.baseUrl),
        userAgent: `${APP_SLUG}-server`,
        redact: (text) => secrets.redact(text),
        registerSecret: (value, expiresAt) => {
          if (expiresAt === null) secrets.add(value);
          else secrets.addExpiring(value, expiresAt);
        },
      }).convertManifest(parsed.data.code, AbortSignal.timeout(30_000));
    } catch (error) {
      const refused =
        error instanceof GitHostError &&
        (error.kind === 'not_found' || error.kind === 'validation');
      this.logger.warn('github app manifest conversion failed', {
        connectionId: connection,
        kind: error instanceof GitHostError ? error.kind : 'unknown',
        message: error instanceof Error ? error.message : String(error),
      });
      await recordCreate(connection, refused ? 'conversion_failed' : 'host_unavailable');
      return this.redirect(publicOrigin, {
        connection,
        error: refused ? 'conversion_failed' : 'host_unavailable',
      });
    }
    if (manifest !== undefined && !manifest.hook_attributes?.active) {
      app = { ...app, webhookSecret: null };
    }
    try {
      await this.storeApp({
        connectionId: connection,
        baseUrl: flow.baseUrl,
        createdBy: flow.userId,
        app,
      });
    } catch (error) {
      // The App exists on GitHub without a connection: its name lets the
      // admin find and delete it there.
      this.logger.error('github app created but not stored; delete it on GitHub', {
        connectionId: connection,
        app: app.name,
        appId: app.id,
        error: error instanceof Error ? error.message : String(error),
      });
      const code: SourceControlCallbackErrorCode =
        error instanceof EncryptionKeyMissingError ? 'encryption_key_missing' : 'internal';
      await recordCreate(connection, code, { app: app.name, appId: app.id });
      return this.redirect(publicOrigin, { connection, error: code });
    }
    this.logger.info('github app connected', {
      connectionId: connection,
      app: app.name,
      appId: app.id,
      webhooks: app.webhookSecret !== null,
    });
    await recordCreate(connection, 'created', {
      app: app.name,
      appId: app.id,
      baseUrl: flow.baseUrl,
      webhooks: app.webhookSecret !== null,
    });
    return { kind: 'redirect', location: installPage(flow.baseUrl, app) };
  }

  /**
   * GitHub's setup callback after an installation (or a change of one):
   * with the admin's login, reads the App's installations with its JWT and
   * stores them. The query is never trusted.
   *
   * An installation of a known connection is recorded in the audit log
   * (`source_control.connection_install`), as is a refused one.
   *
   * @param user - The logged-in account, or null.
   * @param id - The connection id of the path.
   * @param query - The query, as received.
   * @param publicOrigin - The server's browser-facing origin.
   * @param origin - Where the request came from, for the audit log.
   * @returns A redirect to the settings page.
   */
  async setup(
    user: Me | null,
    id: string,
    query: unknown,
    publicOrigin: string,
    origin: AuditOrigin | null = null,
  ): Promise<BrowserAnswer> {
    const connectionId = IdSchema.safeParse(id);
    if (!connectionId.success) return this.redirect(publicOrigin, {});
    const record = await this.registry.connection(connectionId.data);
    if (record?.provider !== 'github' || record.source !== 'settings') {
      return this.redirect(publicOrigin, {});
    }
    // The stored id, not the path's spelling (a UUID in any case finds the
    // same row): one audit target and one once-per-window key per connection.
    const connection = record.id;
    const recordInstall = (
      outcome: 'success' | 'denied' | 'failure',
      result: string,
    ): Promise<boolean> =>
      this.audit.record({
        action: 'source_control.connection_install',
        actor: user === null ? ANONYMOUS_ACTOR : userActor(user),
        target: { kind: 'source_control_connection', id: connection },
        outcome,
        origin,
        metadata: { provider: 'github', result },
        // The setup URL is public and the connection id known to project owners.
        ...(outcome === 'success' ? {} : { dedupe: repeatableRefusal(origin, connection, result) }),
      });
    if (!mayManageSourceControl(user)) {
      await recordInstall('denied', 'admin_required');
      return this.redirect(publicOrigin, { connection, error: 'admin_required' });
    }
    const parsed = GitHubAppSetupQuerySchema.parse(query ?? {});
    const requested = parsed.setup_action === 'request';
    if (requested) {
      // An organisation member asked its owners: kept while nothing is installed.
      await this.db
        .updateTable('source_control_connections')
        .set({ status_reason: 'install_requested' })
        .where('id', '=', connection)
        .where('status', '=', 'action_required')
        .execute();
    }
    await this.kit.check(connection);
    const result = requested ? 'install_requested' : 'installed';
    // The audit log says what the check found, not what the callback claims:
    // installed only once GitHub reports an installation; a request only
    // once the check confirms it pending; anything else (no installation,
    // GitHub failing) is a failure with the stored reason.
    const checked = await this.registry.connection(connection);
    if (checked?.status === 'connected') await recordInstall('success', 'installed');
    else if (
      requested &&
      checked?.status === 'action_required' &&
      checked.statusReason === 'install_requested'
    ) {
      await recordInstall('success', 'install_requested');
    } else await recordInstall('failure', checked?.statusReason ?? checked?.status ?? 'removed');
    return this.redirect(publicOrigin, { connection, outcome: result });
  }

  /**
   * Stores a new App under its reserved connection id, its secrets sealed,
   * in one transaction.
   *
   * @param input - The reserved id, the GitHub, the admin and the App.
   * @throws EncryptionKeyMissingError when the key went away meanwhile.
   * @throws Error when the connection limit was reached since the flow
   *   started (recounted under the connections lock).
   */
  private async storeApp(input: {
    connectionId: string;
    baseUrl: string;
    createdBy: string;
    app: GitHubAppConversion;
  }): Promise<void> {
    const { app } = input;
    const { capabilities, limitations } = gitHubCapabilities(app.webhookSecret !== null);
    await this.db.transaction().execute(async (tx) => {
      await lockSourceControlConnections(tx);
      // Counted again under the lock: other flows (of any provider) may have
      // stored connections since this one started.
      if ((await countActiveConnections(tx)) >= MAX_SOURCE_CONTROL_CONNECTIONS) {
        throw new Error(
          `At most ${String(MAX_SOURCE_CONTROL_CONNECTIONS)} source control connections: the limit was reached meanwhile`,
        );
      }
      await tx
        .insertInto('source_control_connections')
        .values({
          id: input.connectionId,
          provider: 'github',
          vcs: 'git',
          base_url: input.baseUrl,
          display_name: app.name.slice(0, 100),
          status: 'action_required',
          status_reason: 'install_required',
          details: JSON.stringify(
            gitHubDetails({
              appId: app.id,
              slug: app.slug,
              name: app.name,
              owner: app.owner,
              htmlUrl: app.htmlUrl,
              installations: [],
            }),
          ),
          capabilities: JSON.stringify(capabilities),
          limitations: JSON.stringify(limitations),
          reach: JSON.stringify([]),
          created_by: input.createdBy,
          checked_at: sql<Date>`now()`,
        })
        .execute();
      await this.secretStore.put(tx, input.connectionId, GITHUB_PRIVATE_KEY_SECRET, app.privateKey);
      if (app.clientSecret !== null) {
        await this.secretStore.put(tx, input.connectionId, GITHUB_CLIENT_SECRET, app.clientSecret);
      }
      if (app.webhookSecret !== null) {
        await this.secretStore.put(
          tx,
          input.connectionId,
          GITHUB_WEBHOOK_SECRET,
          app.webhookSecret,
        );
      }
    });
  }

  private redirect(publicOrigin: string, query: SourceControlRedirectQuery): BrowserAnswer {
    return { kind: 'redirect', location: `${publicOrigin}${sourceControlSettingsUrl(query)}` };
  }
}

/**
 * Returns the installation page of a new App: GitHub's own `html_url` when it
 * is on the flow's GitHub, else the page built from the slug.
 *
 * @param baseUrl - The flow's GitHub.
 * @param app - The new App.
 * @returns `<html_url>/installations/new`.
 */
function installPage(baseUrl: string, app: GitHubAppConversion): string {
  const origin = URL.parse(app.htmlUrl)?.origin;
  const page = origin === baseUrl ? app.htmlUrl : `${baseUrl}/apps/${encodeURIComponent(app.slug)}`;
  return gitHubAppInstallUrl(page);
}
