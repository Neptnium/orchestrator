import {
  BadRequestException,
  Controller,
  HttpCode,
  HttpException,
  Inject,
  NotFoundException,
  NotImplementedException,
  Param,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID, IdSchema } from '@app/protocol';
import express, { type Request, type Response } from 'express';
import { Public, RawMutation } from '../auth/auth.guard.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { GITHUB_WEBHOOK_SECRET } from '../github/github-source-control-kit.js';
import {
  GITHUB_SIGNATURE_HEADER,
  verifyWebhookSignature,
} from '../github/github-webhook-signature.js';
import { JobsService } from '../jobs/jobs.service.js';
import { environmentConnectionImported } from '../source-control/environment-connection.js';
import { SourceControlRegistry } from '../source-control/source-control-registry.js';
import { SourceControlSecrets } from '../source-control/source-control-secrets.js';
import { DATABASE, type Db } from '../db/database.js';
import { TaskSyncService } from '../task-sync/task-sync.service.js';
import { PullRequestSyncService } from './pull-request-sync.service.js';

/** Path of the route that receives GitHub's webhook deliveries. */
export const GITHUB_WEBHOOK_PATH = '/api/webhooks/github';

/**
 * Largest delivery accepted, in bytes. GitHub caps a payload at 25 MB; the
 * events the server reads stay far below. The body must be read in full to
 * check its signature, so the limit bounds what an unsigned request costs.
 */
export const GITHUB_WEBHOOK_MAX_BYTES = 5 * 1024 * 1024;

const readRawBody = express.raw({
  type: () => true,
  limit: GITHUB_WEBHOOK_MAX_BYTES,
  inflate: false,
});

/**
 * Events GitHub sends to every App about its installations: the server reads
 * the App's installations again (a check of the connection).
 */
export const GITHUB_INSTALLATION_EVENTS = ['installation', 'installation_repositories'] as const;

/** Answer to an accepted webhook delivery. */
export interface GitHubWebhookAccepted {
  /** Always true: the signature was valid. */
  accepted: true;
  /** How many sessions' pull requests will be read again because of it. */
  sessions: number;
}

/**
 * Receives the webhook deliveries of the GitHub Apps.
 *
 * @remarks
 * Not a login route: GitHub authenticates each delivery with an HMAC of the
 * body, keyed with the App's webhook secret: `ORCH_GITHUB_WEBHOOK_SECRET` on
 * `/api/webhooks/github`, the one GitHub generated for a connection on
 * `/api/webhooks/github/:id` (`gitHubAppWebhookPath`). A delivery only makes
 * the sync read the git host sooner, or the connection be checked again
 * (`installation` events); nothing of its content is stored, so replaying
 * one costs a read and changes nothing. Polling stays the fallback when
 * deliveries are lost or not set up.
 */
@Controller('api/webhooks')
export class GitHubWebhookController {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(PullRequestSyncService) private readonly sync: PullRequestSyncService,
    @Inject(SourceControlRegistry) private readonly registry: SourceControlRegistry,
    @Inject(SourceControlSecrets) private readonly secrets: SourceControlSecrets,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(DATABASE) private readonly db: Db,
    @Inject(TaskSyncService) private readonly taskSync: TaskSyncService,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('github-webhook');
  }

  /**
   * Accepts one delivery and asks for a sync of the pull requests it is about.
   *
   * @param request - The request; its body is read here, as raw bytes.
   * @param response - Response passed through to the raw body parser.
   * @returns 202 with the number of sessions concerned.
   * @throws NotImplementedException (501) when no webhook secret is configured.
   * @throws UnsupportedMediaTypeException when the delivery is not JSON
   *   (set the webhook's content type to `application/json`).
   * @throws UnauthorizedException when the signature is missing or wrong.
   * @throws BadRequestException when the signed body is not JSON.
   */
  @Public()
  @RawMutation()
  @Post('github')
  @HttpCode(202)
  async receive(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<GitHubWebhookAccepted> {
    // Once the environment's App is imported as a stored connection, its
    // deliveries are verified with the stored secret: the address GitHub was
    // given keeps working after the variables are removed, and stops with
    // the connection.
    const secret = (await environmentConnectionImported(this.db))
      ? await this.importedSecret()
      : this.config.gitHost.provider === 'github'
        ? this.config.gitHost.github.webhookSecret
        : null;
    if (secret === null) {
      throw new NotImplementedException('GitHub webhooks are not configured on this server');
    }
    return this.accept(request, response, secret, ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID);
  }

  /**
   * Accepts one delivery of a connection's App, signed with that App's own
   * webhook secret.
   *
   * @param id - The connection (`gitHubAppWebhookPath`).
   * @param request - The request; its body is read here, as raw bytes.
   * @param response - Response passed through to the raw body parser.
   * @returns 202 with the number of sessions concerned.
   * @throws NotFoundException for an unknown connection.
   * @throws NotImplementedException (501) when the connection has no webhook secret.
   * @throws UnsupportedMediaTypeException, UnauthorizedException,
   *   BadRequestException as {@link GitHubWebhookController.receive}.
   */
  @Public()
  @RawMutation()
  @Post('github/:id')
  @HttpCode(202)
  async receiveForConnection(
    @Param('id') id: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<GitHubWebhookAccepted> {
    const connectionId = IdSchema.safeParse(id);
    const record = connectionId.success ? await this.registry.connection(connectionId.data) : null;
    if (record?.provider !== 'github' || record.source !== 'settings') {
      throw new NotFoundException('No such GitHub connection');
    }
    const secret = await this.secrets.get(this.db, record.id, GITHUB_WEBHOOK_SECRET);
    if (secret === null) {
      throw new NotImplementedException('This GitHub App has no webhook secret on this server');
    }
    return this.accept(request, response, secret, record.id);
  }

  /**
   * Reads the webhook secret of the environment's App once it is a stored
   * connection.
   *
   * @returns The secret, or null when the connection was removed or has none.
   */
  private async importedSecret(): Promise<string | null> {
    const record = await this.registry.connection(ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID);
    if (record?.provider !== 'github') return null;
    return this.secrets.get(this.db, record.id, GITHUB_WEBHOOK_SECRET);
  }

  /**
   * Reads, verifies and acts on one delivery.
   *
   * @param request - The request.
   * @param response - The response, for the raw body parser.
   * @param secret - The App's webhook secret.
   * @param connectionId - The connection the App is.
   * @returns The answer.
   */
  private async accept(
    request: Request,
    response: Response,
    secret: string,
    connectionId: string,
  ): Promise<GitHubWebhookAccepted> {
    if (request.is('application/json') !== 'application/json') {
      throw new UnsupportedMediaTypeException('Expected Content-Type: application/json');
    }
    await new Promise<void>((resolve, reject) => {
      readRawBody(request, response, (error?: { status?: number }) => {
        if (error === undefined) resolve();
        else reject(new HttpException('Could not read the delivery', error.status ?? 400));
      });
    });
    const raw = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
    if (!verifyWebhookSignature(secret, raw, request.get(GITHUB_SIGNATURE_HEADER))) {
      throw new UnauthorizedException('Invalid webhook signature');
    }
    let payload: unknown;
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      throw new BadRequestException('The delivery is not JSON');
    }
    const event = (request.get('x-github-event') ?? '').slice(0, 100);
    let sessions = 0;
    if ((GITHUB_INSTALLATION_EVENTS as readonly string[]).includes(event)) {
      // A hint: the App's installations are read again, with its own JWT.
      await this.jobs.send('source_control.check', { connectionId });
    } else if (event === 'issues') {
      // A hint for Task Sync: one UPDATE that makes matching rules due. The
      // issue is read again from GitHub later, never taken from the payload.
      await this.taskSync.githubIssueHint(payload);
    } else {
      sessions = await this.sync.handleWebhook(event, payload);
    }
    this.logger.info('github webhook delivery', {
      event,
      connectionId,
      delivery: (request.get('x-github-delivery') ?? '').slice(0, 100),
      sessions,
    });
    return { accepted: true, sessions };
  }
}
