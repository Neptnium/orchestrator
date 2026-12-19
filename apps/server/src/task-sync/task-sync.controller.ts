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
  Req,
} from '@nestjs/common';
import {
  CreateTaskSyncRuleSchema,
  IdSchema,
  UpdateTaskSyncRuleSchema,
  type Me,
  type TaskSyncItem,
  type TaskSyncOverview,
  type TaskSyncRule,
} from '@app/protocol';
import type { Request } from 'express';
import { userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { TaskSyncService } from './task-sync.service.js';

/**
 * Task Sync routes of a project. Route access (`ROUTE_ACCESS`) checks
 * `project.read` for the overview and `project.task_sync.manage` for the
 * rest; rule changes are audited.
 */
@Controller('api/projects/:id/task-sync')
export class TaskSyncController {
  constructor(
    @Inject(TaskSyncService) private readonly taskSync: TaskSyncService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Reads the project's rules and latest synced issues.
   * @param user - Project reader.
   * @param id - Project id.
   * @returns The page's data.
   */
  @Get()
  overview(@CurrentUser() user: Me, @Param('id') id: string): Promise<TaskSyncOverview> {
    return this.taskSync.overview(user, parseInput(IdSchema, id));
  }

  /**
   * Creates a rule.
   * @param user - Project admin; the rule's sessions run as them.
   * @param id - Project id.
   * @param body - The rule.
   * @param request - The request, for the audit log.
   * @returns The rule.
   */
  @Post('rules')
  createRule(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<TaskSyncRule> {
    const projectId = parseInput(IdSchema, id);
    const input = parseInput(CreateTaskSyncRuleSchema, body);
    return this.audit.audited(
      {
        action: 'task_sync.rule_create',
        actor: userActor(user),
        target: { kind: 'project', id: projectId },
        projectId,
        origin: this.audit.origin(request),
        metadata: { label: input.label },
      },
      () => this.taskSync.createRule(user, projectId, input),
      (rule) => ({ metadata: { ruleId: rule.id, label: rule.label } }),
    );
  }

  /**
   * Changes a rule; the editor becomes the account its sessions run as.
   * @param user - Project admin.
   * @param id - Project id.
   * @param ruleId - Rule id.
   * @param body - Fields to change.
   * @param request - The request, for the audit log.
   * @returns The rule.
   */
  @Patch('rules/:ruleId')
  updateRule(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('ruleId') ruleId: string,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<TaskSyncRule> {
    const projectId = parseInput(IdSchema, id);
    const rule = parseInput(IdSchema, ruleId);
    const input = parseInput(UpdateTaskSyncRuleSchema, body);
    const fields = Object.entries(input)
      .filter(([, value]) => value !== undefined)
      .map(([field]) => field);
    return this.audit.audited(
      {
        action: 'task_sync.rule_update',
        actor: userActor(user),
        target: { kind: 'project', id: projectId },
        projectId,
        origin: this.audit.origin(request),
        metadata: { ruleId: rule, fields },
      },
      () => this.taskSync.updateRule(user, projectId, rule, input),
    );
  }

  /**
   * Deletes a rule and its synced issues; their sessions stay.
   * @param user - Project admin.
   * @param id - Project id.
   * @param ruleId - Rule id.
   * @param request - The request, for the audit log.
   */
  @Delete('rules/:ruleId')
  @BodylessMutation()
  @HttpCode(204)
  async deleteRule(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('ruleId') ruleId: string,
    @Req() request: Request,
  ): Promise<void> {
    const projectId = parseInput(IdSchema, id);
    const rule = parseInput(IdSchema, ruleId);
    await this.audit.audited(
      {
        action: 'task_sync.rule_delete',
        actor: userActor(user),
        target: { kind: 'project', id: projectId },
        projectId,
        origin: this.audit.origin(request),
        metadata: { ruleId: rule },
      },
      () => this.taskSync.deleteRule(projectId, rule),
    );
  }

  /**
   * Polls a rule now.
   * @param id - Project id.
   * @param ruleId - Rule id.
   * @returns The rule after the poll.
   */
  @Post('rules/:ruleId/sync')
  @BodylessMutation()
  @HttpCode(200)
  syncNow(@Param('id') id: string, @Param('ruleId') ruleId: string): Promise<TaskSyncRule> {
    return this.taskSync.syncNow(parseInput(IdSchema, id), parseInput(IdSchema, ruleId));
  }

  /**
   * Retries a synced issue's launch or write-back.
   * @param id - Project id.
   * @param itemId - Synced issue id.
   * @returns The synced issue after the retry.
   */
  @Post('items/:itemId/retry')
  @BodylessMutation()
  @HttpCode(200)
  retry(@Param('id') id: string, @Param('itemId') itemId: string): Promise<TaskSyncItem> {
    return this.taskSync.retry(parseInput(IdSchema, id), parseInput(IdSchema, itemId));
  }
}
