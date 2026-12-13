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
  Req,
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
import type { Request } from 'express';
import { userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { selectedOrganization } from '../organizations/organization-access.js';
import { AutomationRunsService } from './automation-runs.service.js';
import { AutomationSchedules } from './automation-schedules.service.js';
import { AutomationsService } from './automations.service.js';

/**
 * Owner-scoped automation definitions, scheduler previews and runs.
 * Creations, changes and deletions are recorded in the audit log (the
 * names of the changed fields, never the prompt).
 */
@Controller('api')
export class AutomationsController {
  constructor(
    @Inject(AutomationsService) private readonly automations: AutomationsService,
    @Inject(AutomationRunsService) private readonly runs: AutomationRunsService,
    @Inject(AutomationSchedules) private readonly schedules: AutomationSchedules,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Lists the user's automations.
   * @param user - Authenticated owner.
   * @param query - Optional project filter.
   * @returns Definitions by name.
   */
  @Get('automations')
  list(@CurrentUser() user: Me, @Query() query: unknown) {
    const filter = parseInput(AutomationListQuerySchema, query);
    return this.automations.list(
      user.id,
      filter.projectId,
      selectedOrganization(user, filter.organizationId) ?? undefined,
    );
  }

  /**
   * Creates an automation in an owned project.
   * @param user - Authenticated owner.
   * @param id - Project id.
   * @param body - Automation definition.
   * @param request - The request, for the audit log.
   * @returns The created definition.
   */
  @Post('projects/:id/automations')
  create(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() request: Request,
  ) {
    const projectId = parseInput(IdSchema, id);
    const input = parseInput(CreateAutomationRequestSchema, body);
    return this.audit.audited(
      {
        action: 'automation.create',
        actor: userActor(user),
        target: { kind: 'automation', id: null },
        projectId,
        origin: this.audit.origin(request),
        metadata: { projectId },
      },
      () => this.automations.create(user.id, projectId, input),
      (automation) => ({ target: { kind: 'automation', id: automation.id } }),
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
   * @param request - The request, for the audit log.
   * @returns The updated definition.
   */
  @Patch('automations/:id')
  update(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() request: Request,
  ) {
    const automationId = parseInput(IdSchema, id);
    const input = parseInput(UpdateAutomationRequestSchema, body);
    const entries = Object.entries(input) as [string, unknown][];
    return this.audit.audited(
      {
        action: 'automation.update',
        actor: userActor(user),
        target: { kind: 'automation', id: automationId },
        origin: this.audit.origin(request),
        metadata: {
          fields: entries.filter(([, value]) => value !== undefined).map(([field]) => field),
        },
      },
      () => this.automations.update(user.id, automationId, input),
    );
  }

  /**
   * Deletes an owned automation and its history.
   * @param user - Authenticated owner.
   * @param id - Automation id.
   * @param request - The request, for the audit log.
   */
  @Delete('automations/:id')
  @BodylessMutation()
  @HttpCode(204)
  async delete(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Req() request: Request,
  ): Promise<void> {
    const automationId = parseInput(IdSchema, id);
    await this.audit.audited(
      {
        action: 'automation.delete',
        actor: userActor(user),
        target: { kind: 'automation', id: automationId },
        origin: this.audit.origin(request),
      },
      () => this.automations.delete(user.id, automationId),
    );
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
   * @param request - HTTP request for audit attribution.
   * @returns The recorded run.
   */
  @Post('automations/:id/run')
  @BodylessMutation()
  run(@CurrentUser() user: Me, @Param('id') id: string, @Req() request: Request) {
    const automationId = parseInput(IdSchema, id);
    return this.audit.audited(
      {
        action: 'automation.run',
        actor: userActor(user),
        target: { kind: 'automation', id: automationId },
        origin: this.audit.origin(request),
      },
      () => this.runs.manual(user.id, automationId),
      (run) => ({ metadata: { runId: run.id } }),
    );
  }
}
