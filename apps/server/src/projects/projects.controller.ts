import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import {
  type AuditAction,
  type Board,
  CreateProjectRequestSchema,
  IdSchema,
  OrganizationFilterQuerySchema,
  type Me,
  type Project,
  ProjectScopeSchema,
  SandboxRegistryCredentialSchema,
  SandboxRegistrySchema,
  UpdateProjectRequestSchema,
} from '@app/protocol';
import type { Request, Response } from 'express';
import type { z } from 'zod';
import { auditFailureOf, userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { SandboxRegistryService } from '../sandbox/sandbox-registry.service.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { ProjectStreamService } from './project-stream.service.js';
import { ProjectsService } from './projects.service.js';

/** One audit event a project update records: its action and details. */
export interface ProjectChange {
  /** The action to record. */
  action: AuditAction;
  /** Its details. */
  metadata: Record<string, unknown>;
}

/**
 * The audit events of a project update: a rename (with the former name), an
 * archiving or its undo, a settings change (the names of the changed
 * sections, never their content: scripts may quote a secret), and the other
 * fields (their names and values).
 *
 * @param update - The validated update.
 * @param before - The project before the update, when it could be read.
 * @returns The events, in that order; empty when nothing is recorded.
 */
export function projectChanges(
  update: z.output<typeof UpdateProjectRequestSchema>,
  before: Project | null,
): ProjectChange[] {
  const changes: ProjectChange[] = [];
  if (update.name !== undefined) {
    changes.push({
      action: 'project.rename',
      metadata: { name: update.name, previousName: before?.name },
    });
  }
  if (update.archived !== undefined) {
    changes.push({
      action: update.archived ? 'project.archive' : 'project.unarchive',
      metadata: {},
    });
  }
  if (update.settings !== undefined) {
    const entries = Object.entries(update.settings) as [string, unknown][];
    const sections = entries.flatMap(([section, value]) =>
      value !== null && typeof value === 'object' && !Array.isArray(value)
        ? Object.keys(value as Record<string, unknown>).map((key) => `${section}.${key}`)
        : [section],
    );
    changes.push({ action: 'project.settings_update', metadata: { sections } });
  }
  const fields = {
    defaultBranch: update.defaultBranch,
    defaultBranchAuto: update.defaultBranchAuto,
    branchPrefix: update.branchPrefix,
    color: update.color,
    initial: update.initial,
  };
  const changed = Object.entries(fields).filter(([, value]) => value !== undefined);
  if (changed.length > 0) {
    changes.push({
      action: 'project.update',
      metadata: { fields: changed.map(([field]) => field), ...Object.fromEntries(changed) },
    });
  }
  return changes;
}

/**
 * A repository URL as the audit log keeps it: its origin and path. A query
 * or a fragment can carry a signature, which no redaction rule knows.
 *
 * @param repoUrl - The project's repository URL (no credentials: the schema refuses them).
 * @returns `https://host/path`, or undefined when it is not a URL.
 */
export function repositoryAddress(repoUrl: string): string | undefined {
  const url = URL.parse(repoUrl);
  return url === null ? undefined : `${url.origin}${url.pathname}`;
}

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
    return this.audit.audited(
      {
        action: 'project.create',
        actor: userActor(user),
        target: { kind: 'project', id: null },
        origin: this.audit.origin(request),
        metadata: { name: input.name, repoUrl: repositoryAddress(input.repoUrl) },
      },
      () => this.projects.create(user, input),
      (project) => ({ target: { kind: 'project', id: project.id } }),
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
   * @returns A boolean configuration status.
   */
  @Put(':id/sandbox-registry/:registry')
  async putSandboxRegistry(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('registry') registry: string,
    @Body() body: unknown,
  ) {
    const project = await this.projects.requireOwned(user, parseInput(IdSchema, id));
    return this.registry.put(
      project.id,
      parseInput(SandboxRegistrySchema, registry),
      parseInput(SandboxRegistryCredentialSchema, body),
    );
  }

  /**
   * Clears the project's login for a registry.
   * @param user - Authenticated user.
   * @param id - Project id.
   * @param registry - Registry host.
   */
  @Delete(':id/sandbox-registry/:registry')
  @BodylessMutation()
  @HttpCode(204)
  async removeSandboxRegistry(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('registry') registry: string,
  ): Promise<void> {
    const project = await this.projects.requireOwned(user, parseInput(IdSchema, id));
    await this.registry.remove(project.id, parseInput(SandboxRegistrySchema, registry));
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
    await this.stream.serve(request, response, user, parsed);
  }
}
