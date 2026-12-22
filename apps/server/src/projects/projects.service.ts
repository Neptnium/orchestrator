import {
  SANDBOX_TOKEN_REVOCATIONS,
  type SandboxTokenRevocations,
} from '../source-control/sandbox-token-revocations.js';
import { OrganizationPoliciesService } from '../organizations/organization-policies.service.js';
import { readSandboxSettings } from '../sandboxes/sandbox-settings.js';
import {
  mcpPolicyViolations,
  projectPolicyViolations,
  requirePolicy,
  supportsCap,
} from '../organizations/policy-checks.js';
import {
  organizationError,
  selectedOrganization,
  organizationActor,
  projectActor,
  requireAction,
} from '../organizations/organization-access.js';
import { projectMembership, projectVisibility } from '../organizations/resource-membership.js';
import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  applyProjectSettingsPatch,
  type AddProjectRepository,
  type Board,
  buildBoard,
  type CreateProjectRequestSchema,
  defaultProjectColor,
  isAllowed,
  MAX_AUDIT_METADATA_LIST_LENGTH,
  type Project,
  type ProjectAccess,
  type ProjectRepository,
  type ProjectRepositoryOption,
  type Me,
  projectInitial,
  type UpdateProjectRequestSchema,
  type UpdateProjectAccess,
  type UpdateProjectRepository,
} from '@app/protocol';
import { sql, type UpdateObject } from 'kysely';
import type { z } from 'zod';
import { AutomationSchedules } from '../automations/automation-schedules.service.js';
import { type AuditEntry, insertAuditEvent, userActor } from '../audit/audit-record.js';
import { RepositoryGrantsService } from '../organizations/repository-grants.service.js';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import type { Database, ProjectRow } from '../db/schema.js';
import {
  ProjectSettingsService,
  projectSettingsOf,
} from '../project-settings/project-settings.service.js';
import type { Actor } from '../sessions/sessions.service.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { sandboxImageRefusal } from '../sandbox/sandbox-registry.service.js';
import { describeSourceControl } from '../source-control/project-source-control.js';
import { SourceControlRegistry } from '../source-control/source-control-registry.js';
import { lockOrganization } from '../organizations/organizations.service.js';
import { DefaultBranchResolver } from './default-branch.js';
import { toProject } from './mappers.js';
import { readProjectAvatar, resolveProjectAvatar } from './project-avatar.js';
import {
  insertProjectRepository,
  lookupRepositoryBranch,
  prepareProjectRepository,
  type ProjectGrantVerification,
  projectRepositories,
  projectRepositoryOptions,
  requireUniqueFolder,
  syncPrimaryBranch,
  toProjectRepository,
} from './project-repositories.js';

/** Order of project names: ignores case and accents, like a person reading the list. */
const NAME_ORDER = new Intl.Collator('en', { sensitivity: 'base', numeric: true });

/**
 * Projects: an organization repository and its settings. Creation,
 * listing, reading, updating (including archiving) and the board.
 *
 * @remarks
 * Project queries are filtered by membership. Each change publishes
 * `project.changed` after it is stored.
 */
@Injectable()
export class ProjectsService {
  constructor(
    @Inject(AutomationSchedules) private readonly schedules: AutomationSchedules,
    @Inject(DATABASE) private readonly db: Db,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(DefaultBranchResolver) private readonly branches: DefaultBranchResolver,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(ProjectSettingsService) private readonly settings: ProjectSettingsService,
    @Inject(OrganizationPoliciesService) private readonly policies: OrganizationPoliciesService,
    @Inject(SourceControlRegistry) private readonly sourceControl: SourceControlRegistry,
    @Inject(RepositoryGrantsService) private readonly repositoryGrants: RepositoryGrantsService,
    @Inject(SANDBOX_TOKEN_REVOCATIONS) private readonly gitTokens: SandboxTokenRevocations,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * Adds to projects the connection their organization may use for each repository
   * (`Project.sourceControl`), as the ranking stands now.
   *
   * @param projects - Projects as stored.
   * @returns The same projects with `sourceControl`.
   */
  private async withSourceControl(projects: Project[]): Promise<Project[]> {
    const described = await describeSourceControl(this.db, this.sourceControl, projects);
    return projects.map((project) => ({
      ...project,
      sourceControl: described.get(project.id) ?? null,
    }));
  }

  private async oneWithSourceControl(project: Project): Promise<Project> {
    const [described] = await this.withSourceControl([project]);
    return described ?? project;
  }

  /**
   * Creates a project.
   *
   * @remarks
   * Without `defaultBranch`, reads the repository's `HEAD` (falling back to
   * `main`) and follows it afterwards (`defaultBranchAuto`); without
   * `color` and `initial`, derives them from the name.
   *
   * @param actor - Authenticated caller.
   * @param request - Validated creation request.
   * @param origin - Where the project write came from, for grant audit events.
   * @returns The new project.
   */
  async create(
    actor: Me,
    request: z.output<typeof CreateProjectRequestSchema>,
    origin?: AuditEntry['origin'],
  ): Promise<Project> {
    const organizationId = selectedOrganization(actor, request.organizationId);
    if (organizationId === null) throw organizationError('not_found');
    const access = await organizationActor(this.db, organizationId, actor);
    requireAction(access, 'project.create');
    const repositories: ProjectRepository[] = [];
    const verifiedGrants: ProjectGrantVerification[] = [];
    for (const input of request.repositories ?? [
      {
        repoUrl: request.repoUrl,
        primary: true,
        ...(request.defaultBranch === undefined ? {} : { defaultBranch: request.defaultBranch }),
      },
    ]) {
      const { repository, verified } = await prepareProjectRepository(
        this.sourceControl,
        this.branches,
        organizationId,
        input,
        input.primary,
        access.instanceAdmin,
      );
      requireUniqueFolder(repositories, repository.folderName);
      repositories.push(repository);
      if (verified !== null) verifiedGrants.push(verified);
    }
    const primary = repositories.find((repository) => repository.primary);
    if (primary === undefined) throw new BadRequestException('Choose a primary repository');
    const avatar = await resolveProjectAvatar(this.sourceControl, organizationId, primary);
    const row = await this.db.transaction().execute(async (tx) => {
      await lockOrganization(tx, organizationId);
      requireAction(await organizationActor(tx, organizationId, actor), 'project.create');
      const project = await tx
        .insertInto('projects')
        .values({
          id: randomUUID(),
          organization_id: organizationId,
          owner_id: actor.id,
          visibility: request.visibility ?? 'public',
          name: request.name,
          repo_url: primary.repoUrl,
          default_branch: primary.defaultBranch,
          default_branch_auto: primary.defaultBranchAuto,
          branch_prefix: request.branchPrefix,
          color: request.color ?? defaultProjectColor(request.name),
          initial: request.initial ?? projectInitial(request.name),
          repository_avatar: JSON.stringify({ enabled: true, ...avatar }),
          archived_at: null,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      for (const repository of repositories)
        await insertProjectRepository(tx, project.id, repository);
      for (const verified of verifiedGrants)
        await this.repositoryGrants.ensureProjectGrant(tx, actor, verified, {
          organizationId,
          projectId: project.id,
          origin,
        });
      await tx
        .insertInto('project_members')
        .values({
          organization_id: organizationId,
          project_id: project.id,
          user_id: actor.id,
          added_by: actor.id,
        })
        .execute();
      return project;
    });
    this.bus.publish('project.changed', { projectId: row.id });
    return this.oneWithSourceControl(toProject(row));
  }

  /**
   * Lists known repository choices for project creation. Only instance admins see ungranted options.
   * @param user - Authenticated account.
   * @param requestedOrganizationId - Organization filter, if supplied.
   * @returns Connections visible to the project creator and their repository choices.
   */
  async repositoryOptions(
    user: Me,
    requestedOrganizationId?: string,
  ): Promise<ProjectRepositoryOption[]> {
    const organizationId = selectedOrganization(user, requestedOrganizationId);
    if (organizationId === null) throw organizationError('not_found');
    const access = await organizationActor(this.db, organizationId, user);
    requireAction(access, 'project.create');
    return projectRepositoryOptions(
      this.db,
      this.sourceControl,
      organizationId,
      access.instanceAdmin,
    );
  }

  /**
   * Lists checkout settings for a visible project.
   * @param user - Authenticated account.
   * @param projectId - Project in scope.
   * @returns The project's repositories, primary first.
   */
  async repositories(user: Me, projectId: string): Promise<ProjectRepository[]> {
    await this.requireOwned(user, projectId);
    return projectRepositories(this.db, projectId);
  }

  /**
   * Adds a secondary checkout. The project lock serializes folder assignment.
   * @param user - Authenticated account.
   * @param projectId - Project in scope.
   * @param input - New repository configuration.
   * @param origin - Where the project write came from, for grant audit events.
   * @returns The added repository.
   */
  async addRepository(
    user: Me,
    projectId: string,
    input: AddProjectRepository,
    origin?: AuditEntry['origin'],
  ): Promise<ProjectRepository> {
    const access = await projectActor(this.db, projectId, user);
    requireAction(access, 'project.settings.edit');
    const project = await this.requireOwned(user, projectId);
    const { repository, verified } = await prepareProjectRepository(
      this.sourceControl,
      this.branches,
      project.organization_id,
      input,
      false,
      access.instanceAdmin,
    );
    await this.db.transaction().execute(async (tx) => {
      if (verified !== null) await lockOrganization(tx, project.organization_id);
      await this.lockRepositoryProject(tx, user, projectId);
      requireUniqueFolder(await projectRepositories(tx, projectId), repository.folderName);
      await insertProjectRepository(tx, projectId, repository);
      if (verified !== null)
        await this.repositoryGrants.ensureProjectGrant(tx, user, verified, {
          organizationId: project.organization_id,
          projectId,
          origin,
        });
      await this.recordRepositoryChange(tx, projectId);
    });
    this.bus.publish('project.changed', { projectId });
    return repository;
  }

  /**
   * Updates checkout settings and, when requested, atomically switches the primary.
   * @param user - Authenticated account.
   * @param projectId - Project in scope.
   * @param repositoryId - Repository within the project.
   * @param input - Checkout changes.
   * @returns The updated repository.
   */
  async updateRepository(
    user: Me,
    projectId: string,
    repositoryId: string,
    input: UpdateProjectRepository,
  ): Promise<ProjectRepository> {
    requireAction(await projectActor(this.db, projectId, user), 'project.settings.edit');
    const project = await this.requireOwned(user, projectId);
    let remoteDefault: string | null = null;
    let avatar: Awaited<ReturnType<typeof resolveProjectAvatar>> | undefined;
    if (input.defaultBranch === null || input.primary === true) {
      const stored = await this.db
        .selectFrom('project_repositories')
        .selectAll()
        .where('project_id', '=', projectId)
        .where('id', '=', repositoryId)
        .executeTakeFirst();
      if (stored === undefined) throw new NotFoundException('Project repository not found');
      if (input.defaultBranch === null) {
        remoteDefault = await lookupRepositoryBranch(
          this.sourceControl,
          this.branches,
          project.organization_id,
          stored.repo_url,
          stored.connection_id,
        );
      }
      if (input.primary === true) {
        avatar = await resolveProjectAvatar(this.sourceControl, project.organization_id, {
          repoUrl: stored.repo_url,
          connectionId: stored.connection_id,
        });
      }
    }
    const updated = await this.db.transaction().execute(async (tx) => {
      const { repository_avatar: savedAvatar } = await this.lockRepositoryProject(
        tx,
        user,
        projectId,
      );
      const repositories = await projectRepositories(tx, projectId);
      const current = repositories.find((repository) => repository.id === repositoryId);
      if (current === undefined) throw new NotFoundException('Project repository not found');
      const folderName = input.folderName ?? current.folderName;
      requireUniqueFolder(
        repositories.filter(({ id }) => id !== repositoryId),
        folderName,
      );
      if (input.primary === true && !current.primary) {
        await tx
          .updateTable('project_repositories')
          .set({ is_primary: false })
          .where('project_id', '=', projectId)
          .where('is_primary', '=', true)
          .execute();
      }
      const row = await tx
        .updateTable('project_repositories')
        .set({
          folder_name: folderName,
          default_branch: input.defaultBranch ?? remoteDefault ?? current.defaultBranch,
          default_branch_auto:
            input.defaultBranch === undefined
              ? current.defaultBranchAuto
              : input.defaultBranch === null,
          is_primary: current.primary || input.primary === true,
        })
        .where('id', '=', repositoryId)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.recordRepositoryChange(
        tx,
        projectId,
        row.is_primary ? row : undefined,
        avatar === undefined ? undefined : { ...savedAvatar, ...avatar },
      );
      return toProjectRepository(row);
    });
    this.bus.publish('project.changed', { projectId });
    return updated;
  }

  /**
   * Removes a secondary checkout. At least the primary always remains.
   * @param user - Authenticated account.
   * @param projectId - Project in scope.
   * @param repositoryId - Repository within the project.
   */
  async removeRepository(user: Me, projectId: string, repositoryId: string): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await this.lockRepositoryProject(tx, user, projectId);
      const repository = await tx
        .selectFrom('project_repositories')
        .select('is_primary')
        .where('project_id', '=', projectId)
        .where('id', '=', repositoryId)
        .executeTakeFirst();
      if (repository === undefined) throw new NotFoundException('Project repository not found');
      if (repository.is_primary)
        throw new ConflictException('Choose another primary repository before removing this one');
      await tx.deleteFrom('project_repositories').where('id', '=', repositoryId).execute();
      await this.recordRepositoryChange(tx, projectId);
    });
    this.bus.publish('project.changed', { projectId });
  }

  private async recordRepositoryChange(
    tx: Tx,
    projectId: string,
    primary?: Pick<ProjectRow, 'repo_url' | 'default_branch' | 'default_branch_auto'>,
    avatar?: ProjectRow['repository_avatar'],
  ): Promise<void> {
    await tx
      .updateTable('projects')
      .set({
        ...(primary === undefined
          ? {}
          : {
              repo_url: primary.repo_url,
              default_branch: primary.default_branch,
              default_branch_auto: primary.default_branch_auto,
            }),
        ...(avatar === undefined ? {} : { repository_avatar: JSON.stringify(avatar) }),
        // The stream compares serialized project payloads with millisecond precision.
        updated_at: sql<Date>`greatest(clock_timestamp(), updated_at + interval '1 millisecond')`,
      })
      .where('id', '=', projectId)
      .execute();
  }

  private async lockRepositoryProject(tx: Tx, user: Me, projectId: string) {
    const locked = await tx
      .selectFrom('projects')
      .select('repository_avatar')
      .where('id', '=', projectId)
      .where(projectMembership(user.id))
      .forUpdate()
      .executeTakeFirst();
    if (locked === undefined) throw new NotFoundException('Project not found');
    requireAction(await projectActor(tx, projectId, user), 'project.settings.edit');
    return locked;
  }

  /**
   * Reads visibility, selected members and the caller's management permission.
   * @param user - Authenticated account.
   * @param projectId - Project in scope.
   * @returns The access configuration.
   * @throws HttpException when the project is missing or hidden.
   */
  async access(user: Me, projectId: string): Promise<ProjectAccess> {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (tx) => {
        const actor = await projectActor(tx, projectId, user);
        const project = await this.requireOwned(user, projectId, tx);
        return this.accessSnapshot(tx, project, isAllowed(actor, 'project.access.manage'));
      });
  }

  /**
   * Changes project visibility and members together, recording the change before committing.
   * @param user - Authenticated account.
   * @param projectId - Project in scope.
   * @param input - Validated visibility or member selection.
   * @param origin - Request origin for the audit log.
   * @returns The updated access configuration.
   * @throws HttpException when access is denied or a selection is outside the organization.
   */
  async updateAccess(
    user: Me,
    projectId: string,
    input: UpdateProjectAccess,
    origin: AuditEntry['origin'],
  ): Promise<ProjectAccess> {
    const updated = await this.db.transaction().execute(async (tx) => {
      const { organization_id: organizationId } = await this.requireOwned(user, projectId, tx);
      await lockOrganization(tx, organizationId);
      const project = await tx
        .selectFrom('projects')
        .selectAll()
        .where('id', '=', projectId)
        .forUpdate()
        .executeTakeFirst();
      if (project === undefined) throw organizationError('not_found');
      requireAction(await projectActor(tx, projectId, user), 'project.access.manage');

      const prior = await this.accessSnapshot(tx, project, true);
      const current = new Set(prior.members.map(({ userId }) => userId));
      const next = new Set(input.memberIds ?? current);
      const creator = await tx
        .selectFrom('organization_members')
        .select('user_id')
        .where('organization_id', '=', organizationId)
        .where('user_id', '=', project.owner_id)
        .executeTakeFirst();
      if (creator !== undefined) next.add(creator.user_id);
      const added = [...next].filter((id) => !current.has(id));
      const removed = [...current].filter((id) => !next.has(id));
      if (added.length > 0) {
        const members = await tx
          .selectFrom('organization_members')
          .select('user_id')
          .where('organization_id', '=', organizationId)
          .where('user_id', 'in', added)
          .execute();
        if (members.length !== added.length)
          throw new BadRequestException('Select members of the project organization');
        await tx
          .insertInto('project_members')
          .values(
            added.map((id) => ({
              organization_id: organizationId,
              project_id: projectId,
              user_id: id,
              added_by: user.id,
            })),
          )
          .execute();
      }
      if (removed.length > 0) {
        await tx
          .deleteFrom('project_members')
          .where('project_id', '=', projectId)
          .where('user_id', 'in', removed)
          .execute();
      }
      const visibility = input.visibility ?? project.visibility;
      if (visibility !== project.visibility || added.length > 0 || removed.length > 0) {
        await tx
          .updateTable('projects')
          .set({ visibility, updated_at: sql<Date>`now()` })
          .where('id', '=', projectId)
          .execute();
        await this.gitTokens.revokeOutstanding(tx, { projectId });
        const pageSize = MAX_AUDIT_METADATA_LIST_LENGTH;
        const total = Math.max(added.length, removed.length, 1);
        for (let offset = 0; offset < total; offset += pageSize) {
          await insertAuditEvent(tx, {
            action: 'project.access_update',
            actor: userActor(user),
            target: { kind: 'project', id: projectId },
            organizationId,
            outcome: 'success',
            origin,
            metadata: {
              visibility,
              previousVisibility: project.visibility,
              added: added.slice(offset, offset + pageSize),
              removed: removed.slice(offset, offset + pageSize),
            },
          });
        }
      }
      return this.accessSnapshot(tx, { ...project, visibility }, true);
    });
    this.bus.publish('project.access_changed', { projectId });
    this.bus.publish('project.changed', { projectId });
    return updated;
  }

  private async accessSnapshot(
    db: DbOrTx,
    project: ProjectRow,
    canManage: boolean,
  ): Promise<ProjectAccess> {
    const rows = await db
      .selectFrom('project_members')
      .select(['user_id', 'added_by', 'added_at'])
      .where('project_id', '=', project.id)
      .orderBy('added_at')
      .orderBy('user_id')
      .execute();
    return {
      visibility: project.visibility,
      creatorId: project.owner_id,
      canManage,
      members: rows.map((row) => ({
        userId: row.user_id,
        addedBy: row.added_by,
        addedAt: row.added_at.toISOString(),
      })),
    };
  }

  /**
   * Lists the actor's projects, archived ones included, by name.
   *
   * @remarks
   * Sorted here rather than by Postgres, whose collation depends on the
   * server's locale support (the Alpine image sorts by code point, so `É`
   * comes after `z`).
   *
   * @param actor - Authenticated caller.
   * @param explicit - Organization id selected for this listing.
   * @returns Projects, sorted by name (ignoring case and accents), then id.
   */
  async list(actor: Me, explicit?: string): Promise<Project[]> {
    const organizationId = selectedOrganization(actor, explicit);
    if (organizationId === null) return [];
    const rows = await this.db
      .selectFrom('projects')
      .selectAll()
      .where(projectVisibility(actor.id))
      .where('organization_id', '=', organizationId)
      .execute();
    return this.withSourceControl(
      rows
        .sort((a, b) => NAME_ORDER.compare(a.name, b.name) || a.id.localeCompare(b.id))
        .map(toProject),
    );
  }

  /**
   * Reads one of the actor's projects.
   *
   * @param actor - Authenticated caller.
   * @param projectId - Project id.
   * @returns The project.
   * @throws NotFoundException when absent or outside the caller’s memberships.
   */
  async get(actor: Actor, projectId: string): Promise<Project> {
    return this.oneWithSourceControl(toProject(await this.requireVisible(actor, projectId)));
  }

  /**
   * Reads an avatar for a project visible to the caller.
   * @param actor - Authenticated caller.
   * @param projectId - Project id.
   * @returns The owner's avatar if it can be served without host credentials.
   */
  async avatar(actor: Actor, projectId: string) {
    const project = await this.requireVisible(actor, projectId);
    return readProjectAvatar(this.db, this.sourceControl, project);
  }

  /**
   * Updates a project's name, default branch (or "auto"), branch prefix,
   * colour, initial, archive state or settings. The repository never changes.
   *
   * @remarks
   * `archived: true` keeps the first archive time when already archived.
   * A new branch prefix applies to sessions created afterwards; existing
   * branches keep their names. A `defaultBranch` stops following the
   * remote; `defaultBranchAuto: true` reads the remote's `HEAD` at once
   * (the branch stays when it cannot be read). `settings` is applied with
   * `applyProjectSettingsPatch` under the row lock, after the agents it
   * names passed the driver catalog; running sessions keep what they
   * started with.
   *
   * @param actor - Authenticated caller.
   * @param projectId - Project id.
   * @param request - Validated update (at least one field).
   * @returns The updated project.
   * @throws NotFoundException when absent or outside the caller’s memberships.
   * @throws HttpException 422 `AgentSettingsApiError` when the catalog refuses an agent.
   */
  async update(
    actor: Actor,
    projectId: string,
    request: z.output<typeof UpdateProjectRequestSchema>,
  ): Promise<Project> {
    const current = await this.requireOwned(actor, projectId);
    const primary =
      request.defaultBranchAuto === true
        ? await this.db
            .selectFrom('project_repositories')
            .select(['id', 'repo_url', 'connection_id'])
            .where('project_id', '=', projectId)
            .where('is_primary', '=', true)
            .executeTakeFirst()
        : undefined;
    const head =
      request.defaultBranchAuto === true
        ? await lookupRepositoryBranch(
            this.sourceControl,
            this.branches,
            current.organization_id,
            primary?.repo_url ?? current.repo_url,
            primary?.connection_id ?? null,
          )
        : null;
    const row = await this.db.transaction().execute(async (tx) => {
      if (request.archived !== undefined) await this.schedules.lock(tx);
      const locked = await tx
        .selectFrom('projects')
        .selectAll()
        .where('id', '=', projectId)
        .where(projectMembership(actor.id))
        .forUpdate()
        .executeTakeFirst();
      if (locked === undefined) throw new NotFoundException('Project not found');
      const changes: UpdateObject<Database, 'projects'> = { updated_at: sql<Date>`now()` };
      if (request.name !== undefined) changes.name = request.name;
      if (request.defaultBranch !== undefined) {
        changes.default_branch = request.defaultBranch;
        changes.default_branch_auto = false;
      }
      if (request.defaultBranchAuto !== undefined) {
        changes.default_branch_auto = request.defaultBranchAuto;
        if (head !== null && locked.repo_url === (primary?.repo_url ?? current.repo_url)) {
          const currentPrimary = await tx
            .selectFrom('project_repositories')
            .select('id')
            .where('project_id', '=', projectId)
            .where('is_primary', '=', true)
            .executeTakeFirst();
          if (currentPrimary?.id === primary?.id) changes.default_branch = head;
        }
      }
      if (request.branchPrefix !== undefined) changes.branch_prefix = request.branchPrefix;
      if (request.color !== undefined) changes.color = request.color;
      if (request.initial !== undefined) changes.initial = request.initial;
      if (request.useRepositoryAvatar !== undefined) {
        changes.repository_avatar = JSON.stringify({
          ...locked.repository_avatar,
          enabled: request.useRepositoryAvatar,
        });
      }
      if (request.archived !== undefined) {
        changes.archived_at = request.archived ? sql<Date>`coalesce(archived_at, now())` : null;
      }
      if (request.settings !== undefined) {
        const patch = request.settings;
        const previous = projectSettingsOf(locked);
        const settings = applyProjectSettingsPatch(previous, patch);
        const layers = await this.policies.layers(tx, locked.organization_id, true);
        const sandboxSettings = await readSandboxSettings(tx, this.config);
        const existing = new Set(
          projectPolicyViolations(layers, previous, this.config, sandboxSettings).map((violation) =>
            JSON.stringify(violation),
          ),
        );
        requirePolicy(
          projectPolicyViolations(layers, settings, this.config, sandboxSettings).filter(
            (violation) => !existing.has(JSON.stringify(violation)),
          ),
        );
        if (patch.mcpServers !== undefined) {
          const previousDeclarations = new Set(
            previous.mcpServers.map((server) => JSON.stringify(server)),
          );
          requirePolicy(
            mcpPolicyViolations(
              layers,
              settings.mcpServers.filter(
                (server) => !previousDeclarations.has(JSON.stringify(server)),
              ),
            ),
          );
        }
        const image = patch.sandboxImage;
        if (image !== undefined && image !== null) {
          const refusal = sandboxImageRefusal(sandboxSettings, image);
          if (refusal !== null) throw new BadRequestException(refusal);
        }
        if (patch.agents !== undefined) await this.settings.checkAgents(actor.id, patch.agents, tx);
        for (const resource of ['diskBytes', 'pidsLimit'] as const) {
          if (
            patch.sandboxResources?.[resource] !== undefined &&
            !supportsCap(this.config, resource)
          ) {
            throw new BadRequestException(
              `The sandbox provider cannot enforce a per-project ${resource} limit.`,
            );
          }
        }
        changes.settings = JSON.stringify(settings);
      }
      const updated = await tx
        .updateTable('projects')
        .set(changes)
        .where('id', '=', projectId)
        .returningAll()
        .executeTakeFirstOrThrow();
      if (request.defaultBranch !== undefined || request.defaultBranchAuto !== undefined) {
        await syncPrimaryBranch(tx, updated);
      }
      if (request.archived !== undefined) {
        await this.schedules.syncProject(tx, projectId, updated.archived_at !== null);
      }
      return updated;
    });
    this.bus.publish('project.changed', { projectId });
    return this.oneWithSourceControl(toProject(row));
  }

  /**
   * Builds a project's board from its sessions (`buildBoard`).
   *
   * @param actor - Authenticated caller.
   * @param projectId - Project id.
   * @returns The board: four columns in stage order.
   * @throws NotFoundException when absent or outside the caller’s memberships.
   */
  async board(actor: Actor, projectId: string): Promise<Board> {
    await this.requireVisible(actor, projectId);
    const sessions = await this.sessions.list(actor, { projectId, archived: false });
    return buildBoard(projectId, sessions);
  }

  /**
   * Reads one of the actor's projects as a row.
   *
   * @param actor - Authenticated caller.
   * @param projectId - Project id.
   * @param db - Connection or transaction to read with.
   * @returns The row.
   * @throws NotFoundException when absent or outside the caller’s memberships.
   */
  async requireOwned(actor: Actor, projectId: string, db: DbOrTx = this.db): Promise<ProjectRow> {
    const row = await db
      .selectFrom('projects')
      .selectAll()
      .where('id', '=', projectId)
      .where(projectMembership(actor.id))
      .executeTakeFirst();
    if (row === undefined) throw new NotFoundException('Project not found');
    return row;
  }

  /**
   * Loads a project for read paths that accept an active Watch link.
   * @param actor - Authenticated reader.
   * @param projectId - Project id.
   * @returns The visible project.
   * @throws NotFoundException if the caller cannot see the project.
   */
  async requireVisible(actor: Actor, projectId: string): Promise<ProjectRow> {
    const row = await this.db
      .selectFrom('projects')
      .selectAll()
      .where('id', '=', projectId)
      .where(projectVisibility(actor.id))
      .executeTakeFirst();
    if (row === undefined) throw new NotFoundException('Project not found');
    return row;
  }
}
