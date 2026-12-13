import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import {
  IdSchema,
  type IssueSearchResult,
  IssueSearchQuerySchema,
  type IssueTrackerSettings,
  type Me,
  PutIssueTrackerRequestSchema,
} from '@app/protocol';
import type { Request } from 'express';
import { userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { IssueTrackersService } from './issue-trackers.service.js';

/** Owner-only project tracker settings and composer search routes. */
@Controller('api/projects/:id')
export class IssueTrackersController {
  constructor(
    @Inject(IssueTrackersService) private readonly trackers: IssueTrackersService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Reads public configuration.
   *
   * @param user - Authenticated user.
   * @param id - Project id.
   * @returns Public tracker settings.
   */
  @Get('issue-tracker')
  @Header('Cache-Control', 'no-store')
  get(@CurrentUser() user: Me, @Param('id') id: string): Promise<IssueTrackerSettings> {
    return this.trackers.settings(user, parseInput(IdSchema, id));
  }

  /**
   * Links a tracker or replaces its credentials.
   *
   * @param user - Authenticated user.
   * @param id - Project id.
   * @param body - Tracker link request.
   * @param request - HTTP request for audit attribution.
   * @returns Public tracker settings.
   */
  @Put('issue-tracker')
  @Header('Cache-Control', 'no-store')
  put(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<IssueTrackerSettings> {
    const projectId = parseInput(IdSchema, id);
    const input = parseInput(PutIssueTrackerRequestSchema, body);
    return this.audit.audited(
      {
        action: 'issue_tracker.set',
        actor: userActor(user),
        target: { kind: 'project', id: projectId },
        origin: this.audit.origin(request),
        metadata: { fields: Object.keys(input) },
      },
      () => this.trackers.put(user, projectId, input),
    );
  }

  /**
   * Disconnects a project's tracker.
   *
   * @param user - Authenticated user.
   * @param id - Project id.
   * @param request - HTTP request for audit attribution.
   * @returns When the tracker has been disconnected.
   */
  @Delete('issue-tracker')
  @HttpCode(204)
  @BodylessMutation()
  remove(@CurrentUser() user: Me, @Param('id') id: string, @Req() request: Request): Promise<void> {
    const projectId = parseInput(IdSchema, id);
    return this.audit.audited(
      {
        action: 'issue_tracker.remove',
        actor: userActor(user),
        target: { kind: 'project', id: projectId },
        origin: this.audit.origin(request),
      },
      () => this.trackers.remove(user, projectId),
    );
  }

  /**
   * Searches the linked scope for issues.
   *
   * @param user - Authenticated user.
   * @param id - Project id.
   * @param query - Optional search term.
   * @returns The first page of live issues.
   */
  @Get('issues')
  @Header('Cache-Control', 'no-store')
  search(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Query() query: unknown,
  ): Promise<IssueSearchResult> {
    return this.trackers.search(
      user,
      parseInput(IdSchema, id),
      parseInput(IssueSearchQuerySchema, query).q,
    );
  }
}
