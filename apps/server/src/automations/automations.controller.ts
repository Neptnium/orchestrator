import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import {
  AutomationListQuerySchema,
  AutomationRunListQuerySchema,
  CreateAutomationRequestSchema,
  IdSchema,
  SchedulePreviewRequestSchema,
  UpdateAutomationRequestSchema,
  type Me,
} from '@app/protocol';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { AutomationRunsService } from './automation-runs.service.js';
import { AutomationSchedules } from './automation-schedules.service.js';
import { AutomationsService } from './automations.service.js';

/** Owner-scoped automation definitions, scheduler previews and runs. */
@Controller('api')
export class AutomationsController {
  constructor(
    @Inject(AutomationsService) private readonly automations: AutomationsService,
    @Inject(AutomationRunsService) private readonly runs: AutomationRunsService,
    @Inject(AutomationSchedules) private readonly schedules: AutomationSchedules,
  ) {}

  /**
   * Lists the user's automations.
   * @param user - Authenticated owner.
   * @param query - Optional project filter.
   * @returns Definitions by name.
   */
  @Get('automations')
  list(@CurrentUser() user: Me, @Query() query: unknown) {
    return this.automations.list(user.id, parseInput(AutomationListQuerySchema, query).projectId);
  }

  /**
   * Creates an automation in an owned project.
   * @param user - Authenticated owner.
   * @param id - Project id.
   * @param body - Automation definition.
   * @returns The created definition.
   */
  @Post('projects/:id/automations')
  create(@CurrentUser() user: Me, @Param('id') id: string, @Body() body: unknown) {
    return this.automations.create(
      user.id,
      parseInput(IdSchema, id),
      parseInput(CreateAutomationRequestSchema, body),
    );
  }

  /**
   * Previews a schedule using pg-boss.
   * @param body - Cron expression, time zone and count.
   * @returns Upcoming firing times.
   */
  @Post('automations/preview')
  @HttpCode(200)
  preview(@Body() body: unknown) {
    const { schedule, count } = parseInput(SchedulePreviewRequestSchema, body);
    return this.schedules.preview(schedule, count);
  }

  /**
   * Reads an owned automation.
   * @param user - Authenticated owner.
   * @param id - Automation id.
   * @returns The definition.
   */
  @Get('automations/:id')
  get(@CurrentUser() user: Me, @Param('id') id: string) {
    return this.automations.get(user.id, parseInput(IdSchema, id));
  }

  /**
   * Changes an owned automation.
   * @param user - Authenticated owner.
   * @param id - Automation id.
   * @param body - Fields to change.
   * @returns The updated definition.
   */
  @Patch('automations/:id')
  update(@CurrentUser() user: Me, @Param('id') id: string, @Body() body: unknown) {
    return this.automations.update(
      user.id,
      parseInput(IdSchema, id),
      parseInput(UpdateAutomationRequestSchema, body),
    );
  }

  /**
   * Deletes an owned automation and its history.
   * @param user - Authenticated owner.
   * @param id - Automation id.
   */
  @Delete('automations/:id')
  @BodylessMutation()
  @HttpCode(204)
  async delete(@CurrentUser() user: Me, @Param('id') id: string): Promise<void> {
    await this.automations.delete(user.id, parseInput(IdSchema, id));
  }

  /**
   * Pages the run history of an owned automation.
   * @param user - Authenticated owner.
   * @param id - Automation id.
   * @param query - Cursor and limit.
   * @returns One page of runs.
   */
  @Get('automations/:id/runs')
  history(@CurrentUser() user: Me, @Param('id') id: string, @Query() query: unknown) {
    return this.runs.history(
      user.id,
      parseInput(IdSchema, id),
      parseInput(AutomationRunListQuerySchema, query),
    );
  }

  /**
   * Requests a manual run of an owned automation.
   * @param user - Authenticated owner.
   * @param id - Automation id.
   * @returns The recorded run.
   */
  @Post('automations/:id/run')
  @BodylessMutation()
  run(@CurrentUser() user: Me, @Param('id') id: string) {
    return this.runs.manual(user.id, parseInput(IdSchema, id));
  }
}
