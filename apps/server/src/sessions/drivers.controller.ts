import { Controller, Get, Inject, NotFoundException, Param, Query } from '@nestjs/common';
import {
  agentAllowlistViolation,
  IdSchema,
  modelProvider,
  usesModelProvider,
  type DriverInfo,
  type Me,
} from '@app/protocol';
import { CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db } from '../db/database.js';
import { OrganizationPoliciesService } from '../organizations/organization-policies.service.js';
import { projectMembership } from '../organizations/resource-membership.js';
import { readDriverCatalog } from './drivers.js';

/** Lists the agent drivers sessions can use, filtered by policy scope. */
@Controller('api')
export class DriversController {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(DATABASE) private readonly db: Db,
    @Inject(OrganizationPoliciesService) private readonly policies: OrganizationPoliciesService,
  ) {}

  /**
   * Lists drivers available for a project-less session.
   * @param user - Authenticated user.
   * @param accountId - Optional account whose model catalog is requested.
   * @param organizationId - Organization in which the caller is choosing an account.
   * @returns One entry per driver.
   */
  @Get('drivers')
  list(
    @CurrentUser() user: Me,
    @Query('accountId') accountId?: unknown,
    @Query('organizationId') organizationId?: unknown,
  ): Promise<DriverInfo[]> {
    return this.catalog(
      user.id,
      null,
      parseInput(IdSchema.optional(), accountId)?.toLowerCase(),
      parseInput(IdSchema.optional(), organizationId)?.toLowerCase() ?? null,
    );
  }

  /**
   * Lists drivers and allowed model choices for sessions in a project.
   * @param user - Authenticated user.
   * @param id - Project id.
   * @param accountId - Optional account whose model catalog is requested.
   * @returns One entry per driver.
   */
  @Get('projects/:id/drivers')
  async forProject(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Query('accountId') accountId?: unknown,
  ): Promise<DriverInfo[]> {
    const project = await this.db
      .selectFrom('projects')
      .select('organization_id')
      .where('id', '=', parseInput(IdSchema, id))
      .where(projectMembership(user.id))
      .executeTakeFirst();
    if (project === undefined) throw new NotFoundException('Project not found');
    return this.catalog(
      user.id,
      project.organization_id,
      parseInput(IdSchema.optional(), accountId)?.toLowerCase(),
    );
  }

  private async catalog(
    userId: string,
    projectOrganizationId: string | null,
    accountId?: string,
    accountOrganizationId: string | null = projectOrganizationId,
  ): Promise<DriverInfo[]> {
    const scope =
      accountOrganizationId === null
        ? undefined
        : { userId, organizationId: accountOrganizationId };
    const [layers, catalog] = await Promise.all([
      this.policies.layers(this.db, projectOrganizationId),
      readDriverCatalog(this.db, this.config, userId, scope, accountId, projectOrganizationId, {
        requireConnection: true,
      }),
    ]);
    const modelPolicy = layers.find(({ policy }) => policy.allowedModels !== undefined);
    return catalog.map((driver) => {
      const implicit = agentAllowlistViolation(layers, driver.id, null);
      const agentRefusal = layers.find(
        ({ policy }) => policy.allowedAgents?.includes(driver.id) === false,
      );
      if (agentRefusal !== undefined) {
        return {
          ...driver,
          available: false,
          reason: `Agent ${driver.id} is outside the ${agentRefusal.scope} policy allowlist.`,
          models: [],
          explicitModelRequired: true,
        };
      }
      if (modelPolicy === undefined) return driver;
      const allowed = (id: string) =>
        agentAllowlistViolation(layers, driver.id, id) === undefined &&
        (!usesModelProvider(driver.id) ||
          driver.models.some((model) => modelProvider(model.id) === modelProvider(id)));
      const models = driver.models
        .filter(({ id }) => allowed(id))
        .map((model) => ({ ...model, isDefault: false }));
      if (driver.modelsSource === 'static') {
        for (const id of new Set(modelPolicy.policy.allowedModels?.[driver.id] ?? [])) {
          if (allowed(id) && !models.some((model) => model.id === id)) {
            models.push({ id, label: id, isDefault: false, supportedEfforts: [] });
          }
        }
      }
      return {
        ...driver,
        models,
        explicitModelRequired: true,
        available: driver.available && models.length > 0,
        reason:
          models.length === 0
            ? (implicit?.message ?? 'No models allowed by policy.')
            : driver.reason,
      };
    });
  }
}
