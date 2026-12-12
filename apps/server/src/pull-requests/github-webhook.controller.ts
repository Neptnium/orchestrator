import {
  BadRequestException,
  Controller,
  HttpCode,
  HttpException,
  Inject,
  NotImplementedException,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import express, { type Request, type Response } from 'express';
import { Public, RawMutation } from '../auth/auth.guard.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import {
  GITHUB_SIGNATURE_HEADER,
  verifyWebhookSignature,
} from '../github/github-webhook-signature.js';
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

/** Answer to an accepted webhook delivery. */
export interface GitHubWebhookAccepted {
  /** Always true: the signature was valid. */
  accepted: true;
  /** How many sessions' pull requests will be read again because of it. */
  sessions: number;
}

/**
 * Receives the webhook deliveries of the GitHub App.
 *
 * @remarks
 * Not a login route: GitHub authenticates each delivery with an HMAC of the
 * body, keyed with the webhook secret (`ORCH_GITHUB_WEBHOOK_SECRET`). A
 * delivery only makes the sync read the git host sooner; nothing of its
 * content is stored, so replaying one costs a read and changes nothing.
 * Polling stays the fallback when deliveries are lost or not set up.
 */
@Controller('api/webhooks')
export class GitHubWebhookController {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(PullRequestSyncService) private readonly sync: PullRequestSyncService,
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
    const secret =
      this.config.gitHost.provider === 'github' ? this.config.gitHost.github.webhookSecret : null;
    if (secret === null) {
      throw new NotImplementedException('GitHub webhooks are not configured on this server');
    }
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
    const sessions = await this.sync.handleWebhook(event, payload);
    this.logger.info('github webhook delivery', {
      event,
      delivery: (request.get('x-github-delivery') ?? '').slice(0, 100),
      sessions,
    });
    return { accepted: true, sessions };
  }
}
