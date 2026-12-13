import {
  ConflictException,
  Controller,
  ForbiddenException,
  HttpCode,
  HttpException,
  Inject,
  NotFoundException,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import express, { type Request, type Response } from 'express';
import { Public, RawMutation } from '../auth/auth.guard.js';
import { DATABASE, type Db } from '../db/database.js';
import { organizationActor, requireAction } from '../organizations/organization-access.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { notificationPermission } from './chat-delivery.service.js';
import { ChatDestinationsService, SLACK_INTERACTIONS_PATH } from './chat-destinations.service.js';
import { parseSlackAction, verifySlackSignature } from './slack-interactions.js';

const readRawBody = express.raw({ type: () => true, limit: '100kb', inflate: false });

/** Slack approval callback, authenticated with the configured app signing secret. */
@Controller()
export class SlackInteractionsController {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(ChatDestinationsService) private readonly destinations: ChatDestinationsService,
    @Inject(SessionsService) private readonly sessions: SessionsService,
  ) {}

  /**
   * Verifies a Slack button click and records the answer to its pending permission.
   * @param request - Slack's form-encoded request.
   * @param response - Response passed through to Nest.
   */
  @Post(SLACK_INTERACTIONS_PATH)
  @Public()
  @RawMutation()
  @HttpCode(200)
  async approve(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    if (request.is('application/x-www-form-urlencoded') !== 'application/x-www-form-urlencoded') {
      throw new UnsupportedMediaTypeException('Expected Slack form data');
    }
    await new Promise<void>((resolve, reject) => {
      readRawBody(request, response, (error?: { status?: number }) => {
        if (error === undefined) resolve();
        else reject(new HttpException('Could not read the Slack request', error.status ?? 400));
      });
    });
    const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
    const action = parseSlackAction(body);
    if (action === null || !this.destinations.available)
      throw new UnauthorizedException('Invalid Slack action');
    const target = await this.db
      .selectFrom('chat_notification_destinations')
      .selectAll()
      .where('id', '=', action.destinationId)
      .where('provider', '=', 'slack')
      .where('approvals', '=', true)
      .executeTakeFirst();
    if (target === undefined) throw new UnauthorizedException('Invalid Slack action');
    const destination = this.destinations.open(target);
    if (
      destination === null ||
      destination.kind === 'teams_webhook' ||
      destination.approvals === undefined ||
      !verifySlackSignature(
        destination.approvals.signingSecret,
        body,
        request.get('x-slack-request-timestamp'),
        request.get('x-slack-signature'),
      )
    )
      throw new UnauthorizedException('Invalid Slack signature');
    if (
      destination.approvals.workspaceId !== action.teamId ||
      destination.approvals.userId !== action.userId ||
      (destination.kind === 'slack_bot' && destination.channelId !== action.channelId)
    )
      throw new ForbiddenException('This Slack identity cannot answer the permission');

    const notice = await this.db
      .selectFrom('notifications')
      .selectAll()
      .where('id', '=', action.notificationId)
      .where('user_id', '=', target.user_id)
      .where('type', '=', 'needs_input')
      .executeTakeFirst();
    if (notice?.session_id == null || notice.request_seq === null) return;
    const permission = await notificationPermission(this.db, notice);
    const option = permission?.options.find(
      (option) => option.kind === (action.decision === 'allow' ? 'allow_once' : 'reject_once'),
    );
    if (permission === null || option === undefined) return;
    try {
      await this.sessions.answerPermission(
        { id: target.user_id },
        notice.session_id,
        permission.requestId,
        { decision: action.decision, optionId: option.optionId },
        {
          requestSeq: notice.request_seq,
          authorize: async (tx) => {
            await this.destinations.lockOwner(tx, target.user_id);
            if (notice.project_id !== null) {
              const project = await tx
                .selectFrom('projects')
                .select('organization_id')
                .where('id', '=', notice.project_id)
                .executeTakeFirst();
              if (project === undefined) throw new NotFoundException('Project not found');
              requireAction(
                await organizationActor(tx, project.organization_id, { id: target.user_id }),
                'session.approve_permission',
              );
            }
            const current = await this.destinations.effective(
              tx,
              target.user_id,
              notice.project_id,
            );
            if (!current.some((row) => row.id === target.id)) {
              throw new ForbiddenException('This Slack destination is no longer active');
            }
          },
        },
      );
    } catch (error) {
      // Slack retries deliveries. A duplicate or expired button has no further effect.
      if (!(error instanceof ConflictException || error instanceof NotFoundException)) throw error;
    }
  }
}
