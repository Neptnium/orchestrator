import { AllowedHosts } from './common/allowed-hosts.js';
import { readWebBuildId, webBuildHeader } from './common/web-build.js';
import { ResourceRequestsService } from './sandboxes/resource-requests.service.js';
import type { ExternalSecretsProviders } from './environment/secrets-provider.js';
import { WebhookDispatcher } from './webhooks/webhook-dispatcher.js';
import { WebhooksService } from './webhooks/webhooks.service.js';
import 'reflect-metadata';
import { existsSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { TLSSocket } from 'node:tls';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ARTIFACT_UPLOAD_TIMEOUT_MS, PUBLISHED_ARTIFACT_VIEW_PATH } from '@app/protocol';
import cookieParser from 'cookie-parser';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'node:http';
import { AgentAccountsService } from './agent-accounts/agent-accounts.service.js';
import { ModelCatalogRefreshService } from './agent-accounts/model-catalog-refresh.service.js';
import { AgentLoginsService } from './agent-accounts/agent-logins.service.js';
import { AppModule } from './app.module.js';
import { PreviewListener } from './preview/preview-listener.service.js';
import { PreviewOrigin } from './preview/preview-origin.js';
import { AutomationRunsService } from './automations/automation-runs.service.js';
import {
  AutomationSchedules,
  type AutomationClock,
} from './automations/automation-schedules.service.js';
import { AuthService } from './auth/auth.service.js';
import { SetupService } from './auth/setup.service.js';
import { jsonBodyParser } from './common/json-body.js';
import { JsonLogger } from './common/logger.js';
import { registerConfigSecrets } from './common/secrets.js';
import type { AppConfig } from './config/config.js';
import { DATABASE, type Db, migrateToLatest } from './db/database.js';
import { EnvironmentService } from './environment/environment.service.js';
import { ServerInstances } from './instances/server-instances.service.js';
import { AttachmentRetentionService } from './jobs/attachment-retention.service.js';
import { DataExports } from './data-lifecycle/data-exports.js';
import { DataRetentionWorker } from './data-lifecycle/data-retention.js';
import { AuditService } from './audit/audit.service.js';
import { BlobCleanupService } from './jobs/blob-cleanup.service.js';
import { SessionHandoffService } from './sessions/session-handoff.service.js';
import { runEnvironmentImport } from './settings/environment-import.js';
import { readSandboxSettingsAtStart } from './sandboxes/sandbox-settings.js';
import { JobsService } from './jobs/jobs.service.js';
import { ModelGatewayService } from './model-gateway/model-gateway.service.js';
import { ChatDeliveryService } from './notifications/chat-delivery.service.js';
import {
  ChatDestinationsService,
  SLACK_INTERACTIONS_PATH,
} from './notifications/chat-destinations.service.js';
import { BudgetRollups } from './budgets/budget-rollups.service.js';
import { NotificationsService } from './notifications/notifications.service.js';
import { PushService } from './notifications/push.service.js';
import { httpObservability } from './observability/http-observability.js';
import { Metrics } from './observability/metrics.js';
import { MetricsEndpoint } from './observability/metrics-endpoint.js';
import { PullRequestsService } from './pull-requests/pull-requests.service.js';
import type { ReviewInputs } from './reviews/review-inputs.js';
import { ReviewReconciler } from './reviews/review-reconciler.js';
import { PullRequestSyncService } from './pull-requests/pull-request-sync.service.js';
import { RunnerGateway } from './runner-gateway/runner-gateway.js';
import { RunnerTls } from './runner-tls/runner-tls.service.js';
import type { SandboxProvider } from './sandbox/sandbox-provider.js';
import { SandboxesService } from './sandboxes/sandboxes.service.js';
import { IssueCommentDelivery } from './issue-trackers/issue-comment-delivery.service.js';
import { TaskSyncService } from './task-sync/task-sync.service.js';
import { IssueTrackersService } from './issue-trackers/issue-trackers.service.js';
import { SourceControlSecrets } from './source-control/source-control-secrets.js';
import { EgressService } from './egress/egress.service.js';
import { SsoProvidersService } from './sso/sso-providers.service.js';
import { SourceControlService } from './source-control/source-control.service.js';
import { RepositoryGrantMigration } from './organizations/repository-grant-migration.js';
import { SandboxTokenRevocationService } from './source-control/sandbox-token-revocation.service.js';

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "worker-src 'self'",
].join('; ');

/** A running server. */
export interface RunningServer {
  /** The Nest application. */
  app: INestApplication;
  /** Base URL it listens on, for example `http://127.0.0.1:3000`. */
  url: string;
  /** URL of the separate metrics listener (`ORCH_METRICS_PORT`), or null when there is none. */
  metricsUrl: string | null;
  /** Local URL of the internal HTTPS listener, or null when disabled. */
  runnerTlsUrl: string | null;
  /** Port of the dedicated preview listener. */
  previewPort: number;
  /** Stops accepting work, closes connections and the database pool. */
  close(): Promise<void>;
}

/**
 * Creates, migrates and starts the server.
 *
 * @remarks
 * Start order: database migrations, settings copied from the environment
 * (`runEnvironmentImport`), this server's registration (several servers
 * can share the database), admin seed (or first-run setup token),
 * environment values (re-sealed, registered for redaction), background
 * jobs, sandbox monitor, metrics listener, HTTP listener, runner WebSocket.
 * Shared by `main.ts` and the integration tests (which pass a test sandbox
 * provider). Tracing is process-wide and started by the caller
 * (`startTracing`), before this.
 *
 * @param config - Validated configuration.
 * @param sandboxProvider - Implementation selected for `config.sandbox.provider`.
 * @param logger - Root logger.
 * @param reviewInputs - Optional pull request and notification adapters.
 * @param automationClock - Optional clock for automation runs and previews.
 * @param secretsProviders - Optional external adapters for tests.
 * @returns The running server.
 * @throws Error when the database is unreachable or a migration fails.
 */
export async function startServer(
  config: AppConfig,
  sandboxProvider: SandboxProvider,
  logger = new JsonLogger(config.logLevel),
  reviewInputs?: ReviewInputs,
  automationClock?: AutomationClock,
  secretsProviders?: ExternalSecretsProviders,
): Promise<RunningServer> {
  registerConfigSecrets(config);
  const resolveRunnerImage = sandboxProvider.resolveRunnerImage?.bind(sandboxProvider);
  if (resolveRunnerImage !== undefined) {
    const references = new Set([config.sandbox.image, config.sandbox.agentsImage]);
    const problems = await Promise.allSettled(
      [...references].map((image) =>
        resolveRunnerImage(image, image === config.sandbox.agentsImage),
      ),
    );
    const messages = problems.flatMap((result) =>
      result.status === 'rejected' ? [String(result.reason)] : [],
    );
    if (messages.length > 0) logger.warn('Sandbox images need attention', { messages });
  }
  const app = await NestFactory.create(
    AppModule.forRoot({
      config,
      logger,
      sandboxProvider,
      ...(reviewInputs === undefined ? {} : { reviewInputs }),
      ...(automationClock === undefined ? {} : { automationClock }),
      ...(secretsProviders === undefined ? {} : { secretsProviders }),
    }),
    {
      logger,
      abortOnError: false,
      bodyParser: false,
    },
  );
  // First, so that its span and its timing cover everything after it.
  if (config.metrics !== null || config.tracing !== null) {
    app.use(httpObservability(config.metrics === null ? null : app.get(Metrics)));
  }
  const hosts = app.get(AllowedHosts);
  app.use((request: Request, response: Response, next: NextFunction) => {
    if (!hosts.allows(request)) {
      hosts.refuse(request, response);
      return;
    }
    const runnerRoute =
      /^\/api\/runner(?:\/|$)/i.test(request.path) || ModelGatewayService.handles(request.url);
    if (request.socket instanceof TLSSocket) {
      if (!runnerRoute) {
        response.sendStatus(404);
        return;
      }
    } else if (runnerRoute && config.sandbox.runnerTls?.required === true) {
      response.status(403).json({ message: 'Runner TLS required' });
      return;
    }
    next();
  });
  // Before any route, so that error answers carry it too.
  app.use(webBuildHeader(readWebBuildId(config.webDist)));
  const previewOrigins = app.get(PreviewOrigin);
  app.use((request: Request, response: Response, next: NextFunction) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    const frames = `frame-src 'self' ${previewOrigins.frameSource}`;
    const viewer = request.method === 'GET' && request.path === PUBLISHED_ARTIFACT_VIEW_PATH;
    response.setHeader(
      'Content-Security-Policy',
      viewer
        ? `${CONTENT_SECURITY_POLICY}; img-src 'self' blob:; media-src 'self' blob:; ${frames} blob:`
        : `${CONTENT_SECURITY_POLICY}; ${frames}`,
    );
    response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader('Referrer-Policy', 'same-origin');
    next();
  });
  // The model gateway streams raw bodies both ways and authenticates with its
  // own tokens: before cookies, the JSON parser and the login guard.
  const modelGateway = app.get(ModelGatewayService);
  app.use((request: Request, response: Response, next: NextFunction) => {
    if (!ModelGatewayService.handles(request.url)) {
      next();
      return;
    }
    void modelGateway.handle(request, response);
  });
  app.use(cookieParser());
  serveWebApp(app, config.webDist, logger);
  const parseJson = jsonBodyParser();
  app.use((req: Request, res: Response, next: NextFunction) => {
    // File uploads and signed webhooks need the original bytes.
    if (
      req.method === 'POST' &&
      (req.path.toLowerCase().replace(/\/$/, '') === SLACK_INTERACTIONS_PATH ||
        /^\/api\/(?:attachments|webhooks\/github(?:\/[^/]+)?|runner\/sessions\/[^/]+\/artifacts)\/?$/i.test(
          req.path,
        ))
    )
      next();
    else parseJson(req, res, next);
  });

  const db = app.get<Db>(DATABASE);
  const runnerTls = app.get(RunnerTls);
  let tlsServer: Awaited<ReturnType<RunnerTls['prepare']>> = null;
  let runnerTlsUrl: string | null;
  try {
    await migrateToLatest(db);
    tlsServer = await runnerTls.prepare(app.getHttpAdapter().getInstance() as Express);
    runnerTlsUrl = await runnerTls.listen(tlsServer);
  } catch (error) {
    await runnerTls.close(tlsServer).catch(() => undefined);
    await app.close().catch(() => undefined);
    await db.destroy().catch(() => undefined);
    throw error;
  }
  // Never stops the start: a failed import is logged and tried again next time.
  await runEnvironmentImport(db, config, logger.child('settings'));
  try {
    // The isolation is a setting (Settings › Sandboxes): checked once the store holds it.
    const { profile } = await readSandboxSettingsAtStart(db, config, logger.child('sandboxes'));
    await sandboxProvider.checkPrerequisites?.(profile);
  } catch (error) {
    await runnerTls.close(tlsServer).catch(() => undefined);
    await app.close().catch(() => undefined);
    await db.destroy().catch(() => undefined);
    throw error;
  }
  const servers = app.get(ServerInstances);
  await servers.register();
  await app.get(AuthService).seedAdmin();
  await app.get(SetupService).prepare();
  await app.get(EnvironmentService).start();
  await app.get(SourceControlSecrets).start();
  await app.get(AgentAccountsService).start();
  await app.get(EgressService).start();
  await app.get(ChatDestinationsService).start();
  await app.get(IssueTrackersService).start();
  await app.get(SsoProvidersService).start();
  await app.get(WebhooksService).rotateKeys();
  const grantMigration = app.get(RepositoryGrantMigration);
  await grantMigration.seed();
  const jobs = app.get(JobsService);
  await jobs.start();
  await app.get(ModelCatalogRefreshService).start();
  await app.get(SessionHandoffService).start();
  await modelGateway.start();
  await app.get(NotificationsService).start();
  await app.get(BudgetRollups).start();
  await app.get(PushService).start();
  await app.get(ChatDeliveryService).start();
  await app.get(AttachmentRetentionService).start();
  await app.get(AuditService).start();
  await app.get(DataExports).start();
  await app.get(DataRetentionWorker).start();
  await app.get(SandboxTokenRevocationService).start();
  await app.get(AutomationSchedules).reconcile();
  const automationRuns = app.get(AutomationRunsService);
  await automationRuns.start();
  const sandboxes = app.get(SandboxesService);
  await sandboxes.start();
  await app.get(ResourceRequestsService).start();
  const reviews = app.get(ReviewReconciler);
  await reviews.start();
  await app.get(PullRequestsService).start();
  const pullRequests = app.get(PullRequestSyncService);
  await pullRequests.start();
  await app.get(SourceControlService).start();
  const agentLogins = app.get(AgentLoginsService);
  agentLogins.start();

  // Before the main listener: an address that cannot be bound fails the start.
  const metricsEndpoint = app.get(MetricsEndpoint);
  const metricsUrl = await metricsEndpoint.start();
  const preview = app.get(PreviewListener);
  const previewPort = await preview.start();
  const server = app.getHttpServer() as Server;
  server.requestTimeout = ARTIFACT_UPLOAD_TIMEOUT_MS;
  await app.listen(config.listenPort, config.listenHost);
  const gateway = app.get(RunnerGateway);
  gateway.attach(server, tlsServer);
  const blobCleanup = app.get(BlobCleanupService);
  blobCleanup.start();
  const issueComments = app.get(IssueCommentDelivery);
  issueComments.start();
  const taskSync = app.get(TaskSyncService);
  await taskSync.start();
  const webhookDispatcher = app.get(WebhookDispatcher);
  webhookDispatcher.start();
  const address = server.address() as AddressInfo;
  await servers.listening(address.port, previewPort);
  const host = config.listenHost === '0.0.0.0' ? '127.0.0.1' : config.listenHost;
  const url = `http://${host}:${address.port.toString()}`;
  logger.info('server listening', { url });
  const grantBackfillAbort = new AbortController();
  const grantBackfill = grantMigration
    .resolvePending(grantBackfillAbort.signal)
    .catch((error: unknown) => {
      if (grantBackfillAbort.signal.aborted) return;
      logger.warn('repository grant backfill interrupted', {
        reason: error instanceof Error ? error.message : 'Unknown backfill error',
      });
    });

  let closing: Promise<void> | null = null;
  return {
    app,
    url,
    metricsUrl,
    runnerTlsUrl,
    previewPort,
    close: () => {
      closing ??= (async () => {
        await metricsEndpoint.stop();
        gateway.close();
        await runnerTls.close(tlsServer);
        await preview.stop();
        sandboxes.stop();
        grantBackfillAbort.abort();
        await agentLogins.stop();
        await blobCleanup.stop();
        await webhookDispatcher.stop();
        await reviews.stop();
        pullRequests.stop();
        await issueComments.stop();
        await taskSync.stop();
        await automationRuns.stop();
        await jobs.stop();
        await servers.stop();
        await grantBackfill;
        // SSE responses never end on their own.
        server.closeAllConnections();
        await app.close();
        await db.destroy();
      })();
      return closing;
    },
  };
}

/**
 * Serves the built SPA: static files, and `index.html` for any other GET
 * outside `/api` (client-side routing).
 *
 * @param app - Nest application.
 * @param webDist - Directory of the built SPA.
 * @param logger - Logger for the "not built" warning.
 */
function serveWebApp(app: INestApplication, webDist: string, logger: JsonLogger): void {
  const index = join(webDist, 'index.html');
  if (!existsSync(index)) {
    logger.warn('web app build not found; only the API is served', { webDist });
    return;
  }
  app.use(
    express.static(webDist, {
      index: false,
      setHeaders: (response, path) => {
        response.setHeader(
          'Cache-Control',
          path.includes('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
        );
      },
    }),
  );
  app.use((request: Request, response: Response, next: NextFunction) => {
    if (request.method !== 'GET' || request.path.startsWith('/api')) {
      next();
      return;
    }
    response.setHeader('Cache-Control', 'no-cache');
    response.sendFile(index);
  });
}
