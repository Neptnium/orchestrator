import { StreamLimits } from '../streams/stream-limits.service.js';
import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import {
  type Board,
  AddProjectRepositorySchema,
  CreateProjectRequestSchema,
  IdSchema,
  OrganizationFilterQuerySchema,
  type Me,
  type Project,
  type ProjectAccess,
  type ProjectRepository,
  type ProjectRepositoryOption,
  ProjectScopeSchema,
  SandboxRegistryCredentialSchema,
  SandboxRegistrySchema,
  UpdateProjectRequestSchema,
  UpdateProjectAccessSchema,
  UpdateProjectRepositorySchema,
} from '@app/protocol';
import type { Request, Response } from 'express';
import { auditFailureOf, userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { projectChanges, repositoryAddress } from '../audit/project-changes.js';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { SandboxRegistryService } from '../sandbox/sandbox-registry.service.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { ProjectStreamService } from './project-stream.service.js';
import { ProjectsService } from './projects.service.js';

/**
 * Projects REST API, board and project stream. Every route requires a login
 * session and membership in the project's organization. Creations and changes
 * are recorded in the audit log.
 */
@Controller('api/projects')
export class ProjectsController {
  constructor(
    @Inject(ProjectsService) private readonly projects: ProjectsService,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(ProjectStreamService) private readonly stream: ProjectStreamService,
    @Inject(StreamLimits) private readonly limits: StreamLimits,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(SandboxRegistryService) private readonly registry: SandboxRegistryService,
  ) {}

  /**
   * Lists the user's projects, archived ones included.
   *
   * @param user - Authenticated user.
   * @param query - Optional explicit organization filter.
   * @returns `Project[]`, by name.
   */
  @Get()
  list(@CurrentUser() user: Me, @Query() query: unknown): Promise<Project[]> {
    return this.projects.list(
      user,
      parseInput(OrganizationFilterQuerySchema, query).organizationId,
    );
  }

  /**
   * Serves the primary repository owner's avatar to a project viewer.
   * @param user - Authenticated user.
   * @param id - Project id.
   * @param response - Same-origin image response.
   * @throws NotFoundException when the project or avatar is unavailable.
   */
  @Get(':id/avatar')
  async avatar(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Res() response: Response,
  ): Promise<void> {
    response.setHeader('Cache-Control', 'private, no-store');
    const avatar = await this.projects.avatar(user, parseInput(IdSchema, id));
    if (avatar === null) throw new NotFoundException('Project avatar unavailable');
    response.setHeader('Content-Type', avatar.type);
    response.send(avatar.bytes);
  }

  /**
   * Creates a project.
   *
   * @param user - Authenticated user.
   * @param body - `CreateProjectRequest`.
   * @param request - The request, for the audit log.
   * @returns The new project (201).
   */
  @Post()
  create(
    @CurrentUser() user: Me,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<Project> {
    const input = parseInput(CreateProjectRequestSchema, body);
    const origin = this.audit.origin(request);
    return this.audit.audited(
      {
        action: 'project.create',
        actor: userActor(user),
        target: { kind: 'project', id: null },
        origin,
        metadata: {
          name: input.name,
          repoUrl: repositoryAddress(input.repoUrl),
          visibility: input.visibility ?? 'public',
        },
      },
      () => this.projects.create(user, input, origin),
      (project) => ({
        target: { kind: 'project', id: project.id },
        ...(project.organizationId === undefined ? {} : { organizationId: project.organizationId }),
      }),
    );
  }

  /**
   * Lists repository choices for a project creator's organization.
   * @param user - Authenticated account.
   * @param query - Optional organization filter.
   * @returns Available connections and repository names.
   */
  @Get('repository-options')
  repositoryOptions(
    @CurrentUser() user: Me,
    @Query() query: unknown,
  ): Promise<ProjectRepositoryOption[]> {
    return this.projects.repositoryOptions(
      user,
      parseInput(OrganizationFilterQuerySchema, query).organizationId,
    );
  }

  /**
   * Lists the repositories of a visible project.
   * @param user - Authenticated account.
   * @param id - Project id.
   * @returns The checkout list, primary first.
   */
  @Get(':id/repositories')
  repositories(@CurrentUser() user: Me, @Param('id') id: string): Promise<ProjectRepository[]> {
    return this.projects.repositories(user, parseInput(IdSchema, id));
  }

  /**
   * Adds a checkout to a project.
   * @param user - Authenticated account.
   * @param id - Project id.
   * @param body - Repository input.
   * @param request - HTTP request for audit attribution.
   * @returns The added checkout.
   */
  @Post(':id/repositories')
  addRepository(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<ProjectRepository> {
    const projectId = parseInput(IdSchema, id);
    const input = parseInput(AddProjectRepositorySchema, body);
    const origin = this.audit.origin(request);
    return this.audit.audited(
      {
        action: 'project.settings_update',
        actor: userActor(user),
        target: { kind: 'project', id: projectId },
        origin,
        metadata: { sections: ['repositories'], operation: 'add' },
      },
      () => this.projects.addRepository(user, projectId, input, origin),
      (added) => ({
        metadata: { sections: ['repositories'], operation: 'add', repositoryId: added.id },
      }),
    );
  }

  /**
   * Edits a checkout or makes it the primary.
   * @param user - Authenticated account.
   * @param id - Project id.
   * @param repositoryId - Repository id within the project.
   * @param body - Repository settings patch.
   * @param request - HTTP request for audit attribution.
   * @returns The updated checkout.
   */
  @Patch(':id/repositories/:repositoryId')
  updateRepository(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('repositoryId') repositoryId: string,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<ProjectRepository> {
    const projectId = parseInput(IdSchema, id);
    const repository = parseInput(IdSchema, repositoryId).toLowerCase();
    const input = parseInput(UpdateProjectRepositorySchema, body);
    return this.audit.audited(
      {
        action: 'project.settings_update',
        actor: userActor(user),
        target: { kind: 'project', id: projectId },
        origin: this.audit.origin(request),
        metadata: { sections: ['repositories'], operation: 'update', repositoryId: repository },
      },
      () => this.projects.updateRepository(user, projectId, repository, input),
    );
  }

  /**
   * Removes a secondary checkout.
   * @param user - Authenticated account.
   * @param id - Project id.
   * @param repositoryId - Repository id within the project.
   * @param request - HTTP request for audit attribution.
   * @returns When the checkout has been removed.
   */
  @Delete(':id/repositories/:repositoryId')
  @HttpCode(204)
  @BodylessMutation()
  removeRepository(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('repositoryId') repositoryId: string,
    @Req() request: Request,
  ): Promise<void> {
    const projectId = parseInput(IdSchema, id);
    const repository = parseInput(IdSchema, repositoryId).toLowerCase();
    return this.audit.audited(
      {
        action: 'project.settings_update',
        actor: userActor(user),
        target: { kind: 'project', id: projectId },
        origin: this.audit.origin(request),
        metadata: { sections: ['repositories'], operation: 'remove', repositoryId: repository },
      },
      () => this.projects.removeRepository(user, projectId, repository),
    );
  }

  /**
   * Reads a project.
   *
   * @param user - Authenticated user.
   * @param id - Project id.
   * @returns The project.
   */
  @Get(':id')
  get(@CurrentUser() user: Me, @Param('id') id: string): Promise<Project> {
    return this.projects.get(user, parseInput(IdSchema, id));
  }

  /**
   * Reads the access configuration of a visible project.
   * @param user - Authenticated user.
   * @param id - Project id.
   * @returns The project access configuration.
   */
  @Get(':id/access')
  access(@CurrentUser() user: Me, @Param('id') id: string): Promise<ProjectAccess> {
    return this.projects.access(user, parseInput(IdSchema, id).toLowerCase());
  }

  /**
   * Updates project visibility or selected members.
   * @param user - Authenticated user.
   * @param id - Project id.
   * @param body - Visibility and member selection.
   * @param request - HTTP request supplying audit origin.
   * @returns The updated project access configuration.
   */
  @Patch(':id/access')
  async updateAccess(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<ProjectAccess> {
    const projectId = parseInput(IdSchema, id).toLowerCase();
    const origin = this.audit.origin(request);
    try {
      return await this.projects.updateAccess(
        user,
        projectId,
        parseInput(UpdateProjectAccessSchema, body),
        origin,
      );
    } catch (error) {
      const failure = auditFailureOf(error);
      await this.audit.record({
        action: 'project.access_update',
        actor: userActor(user),
        target: { kind: 'project', id: projectId },
        origin,
        ...failure,
      });
      throw error;
    }
  }

  /**
   * Updates a project; `{ archived: true }` archives it.
   *
   * @param user - Authenticated user.
   * @param id - Project id.
   * @param body - `UpdateProjectRequest`, at least one field.
   * @param request - The request, for the audit log.
   * @returns The updated project.
   * @throws ForbiddenException when a non-admin selects a repository Dockerfile.
   */
  @Patch(':id')
  async update(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<Project> {
    const projectId = parseInput(IdSchema, id);
    const update = parseInput(UpdateProjectRequestSchema, body);
    const before =
      update.name === undefined ? null : await this.projects.get(user, projectId).catch(() => null);
    const changes = projectChanges(update, before);
    if (update.useRepositoryAvatar !== undefined) {
      changes.push({
        action: 'project.update',
        metadata: {
          fields: ['useRepositoryAvatar'],
          useRepositoryAvatar: update.useRepositoryAvatar,
        },
      });
    }
    const record = async (
      outcome: 'success' | 'denied' | 'failure',
      extra: Record<string, unknown>,
    ): Promise<void> => {
      for (const change of changes) {
        await this.audit.record({
          action: change.action,
          actor: userActor(user),
          target: { kind: 'project', id: projectId },
          outcome,
          origin: this.audit.origin(request),
          metadata: { ...change.metadata, ...extra },
        });
      }
    };
    let project: Project;
    try {
      if (update.settings?.sandboxImage?.kind === 'dockerfile' && user.admin !== true) {
        throw new ForbiddenException('Only an administrator can enable a Dockerfile build');
      }
      project = await this.projects.update(user, projectId, update);
    } catch (error) {
      const failure = auditFailureOf(error);
      await record(failure.outcome, failure.metadata);
      throw error;
    }
    await record('success', {});
    return project;
  }

  /**
   * Reports whether this project has a login for a registry.
   * @param user - Authenticated user.
   * @param id - Project id.
   * @param registry - Registry host.
   * @returns A boolean configuration status.
   */
  @Get(':id/sandbox-registry/:registry')
  async sandboxRegistry(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('registry') registry: string,
  ) {
    const project = await this.projects.requireOwned(user, parseInput(IdSchema, id));
    return {
      configured: await this.registry.configured(
        project.id,
        parseInput(SandboxRegistrySchema, registry),
      ),
    };
  }

  /**
   * Stores a registry login for this project.
   * @param user - Authenticated user.
   * @param id - Project id.
   * @param registry - Registry host.
   * @param body - Write-only username and password.
   * @param request - HTTP request for audit attribution.
   * @returns A boolean configuration status.
   */
  @Put(':id/sandbox-registry/:registry')
  async putSandboxRegistry(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('registry') registry: string,
    @Body() body: unknown,
    @Req() request: Request,
  ) {
    const projectId = parseInput(IdSchema, id);
    const host = parseInput(SandboxRegistrySchema, registry);
    const input = parseInput(SandboxRegistryCredentialSchema, body);
    return this.audit.audited(
      {
        action: 'project.registry_login_set',
        actor: userActor(user),
        target: { kind: 'project', id: projectId },
        origin: this.audit.origin(request),
        metadata: { registry: host },
      },
      async () => {
        await this.projects.requireOwned(user, projectId);
        return this.registry.put(projectId, host, input);
      },
    );
  }

  /**
   * Clears the project's login for a registry.
   * @param user - Authenticated user.
   * @param id - Project id.
   * @param registry - Registry host.
   * @param request - HTTP request for audit attribution.
   */
  @Delete(':id/sandbox-registry/:registry')
  @BodylessMutation()
  @HttpCode(204)
  async removeSandboxRegistry(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('registry') registry: string,
    @Req() request: Request,
  ): Promise<void> {
    const projectId = parseInput(IdSchema, id);
    const host = parseInput(SandboxRegistrySchema, registry);
    await this.audit.audited(
      {
        action: 'project.registry_login_remove',
        actor: userActor(user),
        target: { kind: 'project', id: projectId },
        origin: this.audit.origin(request),
        metadata: { registry: host },
      },
      async () => {
        await this.projects.requireOwned(user, projectId);
        await this.registry.remove(projectId, host);
      },
    );
  }

  /**
   * Builds the project's board.
   *
   * @param user - Authenticated user.
   * @param id - Project id.
   * @returns The `Board`.
   */
  @Get(':id/board')
  board(@CurrentUser() user: Me, @Param('id') id: string): Promise<Board> {
    return this.projects.board(user, parseInput(IdSchema, id));
  }

  /**
   * Streams the project's sessions as SSE (`snapshot`, `project`, `session`,
   * `session-removed`).
   *
   * @param user - Authenticated user.
   * @param scope - Project id, or `none` for the project-less sessions.
   * @param request - Express request.
   * @param response - Express response.
   */
  @Get(':scope/stream')
  async streamProject(
    @CurrentUser() user: Me,
    @Param('scope') scope: string,
    @Req() request: Request,
    @Res() response: Response,
  ): Promise<void> {
    const parsed = parseInput(ProjectScopeSchema, scope);
    await this.sessions.requireScope(user, parsed);
    await this.limits.admitSse(request, response, user.id);
    await this.stream.serve(request, response, user, parsed);
  }
}
