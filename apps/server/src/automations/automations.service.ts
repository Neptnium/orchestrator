import { resolveAgentAccount } from '../agent-accounts/agent-account-access.js';
import { projectMembership } from '../organizations/resource-membership.js';
import { randomUUID } from 'node:crypto';
import { HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  AGENT_SETTINGS_ERROR_HTTP_STATUS,
  checkAgentSettings,
  MAX_AUTOMATIONS_PER_PROJECT,
  ProjectSettingsSchema,
  projectRoleAgent,
  resolveSessionAgent,
  type AgentSettingsApiError,
  type Automation,
  type AutomationList,
  type CreateAutomationRequestSchema,
  type SessionAgentChoice,
  type UpdateAutomationRequestSchema,
} from '@app/protocol';
import { sql, type Selectable, type UpdateObject } from 'kysely';
import type { z } from 'zod';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import type { AutomationsTable, Database } from '../db/schema.js';
import { ProjectsService } from '../projects/projects.service.js';
import { readDriverCatalog } from '../sessions/drivers.js';
import { automationError } from './automation-errors.js';
import { toAutomationRun } from './automation-records.js';
import { AutomationSchedules } from './automation-schedules.service.js';

type AutomationRow = Selectable<AutomationsTable> & { archived_at: Date | null };

/** Owner-scoped automation definitions (scheduled or event-triggered) and schedule presentation. */
@Injectable()
export class AutomationsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(ProjectsService) private readonly projects: ProjectsService,
    @Inject(AutomationSchedules) private readonly schedules: AutomationSchedules,
  ) {}

  /**
   * Lists the user's automations across projects or for a single owned project.
   * @param ownerId - Authenticated user.
   * @param projectId - Optional project scope.
   * @param organizationId - Selected organization for a list without a project.
   * @returns Definitions by name.
   */
  async list(
    ownerId: string,
    projectId?: string,
    organizationId: string | null = null,
  ): Promise<AutomationList> {
    let owned = this.owned(this.db, ownerId);
    if (projectId !== undefined) {
      await this.projects.requireOwned({ id: ownerId }, projectId);
      owned = owned.where('project_id', '=', projectId);
    } else {
      if (organizationId === null) return [];
      owned = owned.where('projects.organization_id', '=', organizationId);
    }
    const rows = await owned.orderBy('automations.name').orderBy('automations.id').execute();
    return Promise.all(rows.map((row) => this.toAutomation(row)));
  }

  /**
   * Reads one automation through project ownership.
   * @param ownerId - Authenticated user.
   * @param id - Automation id.
   * @returns The definition with its last run and next firing.
   */
  async get(ownerId: string, id: string): Promise<Automation> {
    return this.toAutomation(await this.requireOwned(this.db, ownerId, id));
  }

  /**
   * Creates a definition and, if enabled and scheduled, installs its schedule.
   * @param ownerId - Authenticated user.
   * @param projectId - Owning project.
   * @param request - Validated definition.
   * @returns The created automation.
   */
  async create(
    ownerId: string,
    projectId: string,
    request: z.output<typeof CreateAutomationRequestSchema>,
  ): Promise<Automation> {
    const row = await this.db.transaction().execute(async (tx) => {
      await this.schedules.lock(tx);
      const project = await this.projects.requireOwned({ id: ownerId }, projectId, tx);
      if (request.enabled && project.archived_at !== null)
        throw automationError('project_archived');
      const { count } = await tx
        .selectFrom('automations')
        .select((eb) => eb.fn.countAll<number>().as('count'))
        .where('project_id', '=', projectId)
        .executeTakeFirstOrThrow();
      if (count >= MAX_AUTOMATIONS_PER_PROJECT) throw automationError('limit_reached');
      if (request.schedule !== undefined) this.schedules.preview(request.schedule, 1);
      await this.checkAgent(tx, ownerId, project.organization_id, project.settings, request.agent);
      const created = await tx
        .insertInto('automations')
        .values({
          id: randomUUID(),
          project_id: projectId,
          created_by: ownerId,
          name: request.name,
          prompt: request.prompt,
          cron: request.schedule?.cron ?? null,
          time_zone: request.schedule?.timeZone ?? null,
          event_trigger: request.event === undefined ? null : JSON.stringify(request.event),
          agent: JSON.stringify(request.agent),
          enabled: request.enabled,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.schedules.sync(tx, created, project.archived_at !== null);
      return { ...created, archived_at: project.archived_at };
    });
    return this.toAutomation(row);
  }

  /**
   * Updates a definition and synchronizes its schedule. A `schedule` makes it
   * a scheduled automation, an `event` trigger an event automation.
   * @param ownerId - Authenticated user.
   * @param id - Automation id.
   * @param request - Validated patch.
   * @returns The updated automation.
   */
  async update(
    ownerId: string,
    id: string,
    request: z.output<typeof UpdateAutomationRequestSchema>,
  ): Promise<Automation> {
    const row = await this.db.transaction().execute(async (tx) => {
      await this.schedules.lock(tx);
      const existing = await this.requireOwned(tx, ownerId, id);
      if (request.enabled === true && existing.archived_at !== null) {
        throw automationError('project_archived');
      }
      const schedule =
        request.schedule ??
        (request.event === undefined && existing.cron !== null && existing.time_zone !== null
          ? { cron: existing.cron, timeZone: existing.time_zone }
          : null);
      if (schedule !== null) this.schedules.preview(schedule, 1);
      if (request.agent !== undefined || request.enabled === true) {
        const project = await this.projects.requireOwned({ id: ownerId }, existing.project_id, tx);
        await this.checkAgent(
          tx,
          ownerId,
          project.organization_id,
          project.settings,
          request.agent ?? existing.agent,
        );
      }
      const changes: UpdateObject<Database, 'automations'> = { updated_at: sql<Date>`now()` };
      if (request.name !== undefined) changes.name = request.name;
      if (request.prompt !== undefined) changes.prompt = request.prompt;
      if (request.schedule !== undefined) {
        changes.cron = request.schedule.cron;
        changes.time_zone = request.schedule.timeZone;
        changes.event_trigger = null;
      }
      if (request.event !== undefined) {
        changes.cron = null;
        changes.time_zone = null;
        changes.event_trigger = JSON.stringify(request.event);
      }
      if (request.agent !== undefined) changes.agent = JSON.stringify(request.agent);
      if (request.enabled !== undefined) changes.enabled = request.enabled;
      const updated = await tx
        .updateTable('automations')
        .set(changes)
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.schedules.sync(tx, updated, existing.archived_at !== null);
      return { ...updated, archived_at: existing.archived_at };
    });
    return this.toAutomation(row);
  }

  /**
   * Deletes an owned definition, its histories and its schedule.
   * @param ownerId - Authenticated user.
   * @param id - Automation id.
   */
  async delete(ownerId: string, id: string): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await this.schedules.lock(tx);
      await this.requireOwned(tx, ownerId, id);
      const row = await tx
        .deleteFrom('automations')
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.schedules.sync(tx, row, true);
    });
  }

  private owned(db: DbOrTx, ownerId: string) {
    return db
      .selectFrom('automations')
      .innerJoin('projects', 'projects.id', 'automations.project_id')
      .where(projectMembership(ownerId))
      .selectAll('automations')
      .select('projects.archived_at');
  }

  private async requireOwned(db: DbOrTx, ownerId: string, id: string): Promise<AutomationRow> {
    const row = await this.owned(db, ownerId).where('automations.id', '=', id).executeTakeFirst();
    if (row === undefined) throw new NotFoundException('Automation not found');
    return row;
  }

  private async toAutomation(row: AutomationRow): Promise<Automation> {
    const last = await this.db
      .selectFrom('automation_runs')
      .selectAll()
      .where('automation_id', '=', row.id)
      .orderBy('position', 'desc')
      .limit(1)
      .executeTakeFirst();
    const schedule =
      row.cron === null || row.time_zone === null
        ? null
        : { cron: row.cron, timeZone: row.time_zone };
    const nextRunAt =
      schedule !== null && row.enabled && row.archived_at === null
        ? (this.schedules.preview(schedule, 1).nextRuns[0] ?? null)
        : null;
    return {
      id: row.id,
      projectId: row.project_id,
      name: row.name,
      prompt: row.prompt,
      schedule,
      event: row.event_trigger,
      enabled: row.enabled,
      nextRunAt,
      agent: row.agent,
      lastRun: last === undefined ? null : toAutomationRun(last),
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    };
  }

  private async checkAgent(
    tx: Tx,
    ownerId: string,
    organizationId: string,
    settings: unknown,
    choice: SessionAgentChoice,
  ): Promise<void> {
    const agent = resolveSessionAgent(
      choice,
      projectRoleAgent(ProjectSettingsSchema.parse(settings), 'worker'),
    );
    const scope = { userId: ownerId, organizationId };
    const accountId = choice.accountId ?? undefined;
    if (
      accountId !== undefined &&
      (await resolveAgentAccount(tx, scope, agent.driver, accountId)) === undefined
    )
      throw new NotFoundException('No usable account of this agent matches the selection');
    const problems = checkAgentSettings(
      agent,
      await readDriverCatalog(tx, this.config, ownerId, scope, accountId),
      'worker',
    );
    if (problems.length === 0) return;
    const body: AgentSettingsApiError = {
      code: 'invalid_agent',
      statusCode: AGENT_SETTINGS_ERROR_HTTP_STATUS,
      error: 'Unprocessable Entity',
      message: 'Invalid automation agent settings',
      problems,
    };
    throw new HttpException(body, AGENT_SETTINGS_ERROR_HTTP_STATUS);
  }
}
