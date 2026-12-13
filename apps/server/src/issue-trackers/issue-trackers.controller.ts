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
} from '@nestjs/common';
import {
  IdSchema,
  type IssueSearchResult,
  IssueSearchQuerySchema,
  type IssueTrackerSettings,
  type Me,
  PutIssueTrackerRequestSchema,
} from '@app/protocol';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { IssueTrackersService } from './issue-trackers.service.js';

/** Owner-only project tracker settings and composer search routes. */
@Controller('api/projects/:id')
export class IssueTrackersController {
  constructor(@Inject(IssueTrackersService) private readonly trackers: IssueTrackersService) {}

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
   * @returns Public tracker settings.
   */
  @Put('issue-tracker')
  @Header('Cache-Control', 'no-store')
  put(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<IssueTrackerSettings> {
    return this.trackers.put(
      user,
      parseInput(IdSchema, id),
      parseInput(PutIssueTrackerRequestSchema, body),
    );
  }

  /**
   * Disconnects a project's tracker.
   *
   * @param user - Authenticated user.
   * @param id - Project id.
   * @returns When the tracker has been disconnected.
   */
  @Delete('issue-tracker')
  @HttpCode(204)
  @BodylessMutation()
  remove(@CurrentUser() user: Me, @Param('id') id: string): Promise<void> {
    return this.trackers.remove(user, parseInput(IdSchema, id));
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
