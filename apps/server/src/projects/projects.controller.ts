import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Patch,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import {
  type Board,
  CreateProjectRequestSchema,
  IdSchema,
  type Me,
  type Project,
  ProjectScopeSchema,
  UpdateProjectRequestSchema,
} from '@app/protocol';
import type { Request, Response } from 'express';
import { CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { ProjectStreamService } from './project-stream.service.js';
import { ProjectsService } from './projects.service.js';

/**
 * Projects REST API, board and project stream. Every route requires a login
 * session; another user's project is "not found".
 */
@Controller('api/projects')
export class ProjectsController {
  constructor(
    @Inject(ProjectsService) private readonly projects: ProjectsService,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(ProjectStreamService) private readonly stream: ProjectStreamService,
  ) {}

  /**
   * Lists the user's projects, archived ones included.
   *
   * @param user - Authenticated user.
   * @returns `Project[]`, by name.
   */
  @Get()
  list(@CurrentUser() user: Me): Promise<Project[]> {
    return this.projects.list(user);
  }

  /**
   * Creates a project.
   *
   * @param user - Authenticated user.
   * @param body - `CreateProjectRequest`.
   * @returns The new project (201).
   */
  @Post()
  create(@CurrentUser() user: Me, @Body() body: unknown): Promise<Project> {
    return this.projects.create(user, parseInput(CreateProjectRequestSchema, body));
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
   * @returns The updated project.
   * @throws BadRequestException if the patch includes project settings or automatic branch mode.
   */
  @Patch(':id')
  update(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<Project> {
    const projectId = parseInput(IdSchema, id);
    const update = parseInput(UpdateProjectRequestSchema, body);
    if (update.settings !== undefined || update.defaultBranchAuto !== undefined) {
      throw new BadRequestException('Updating settings or defaultBranchAuto is not supported yet');
    }
    return this.projects.update(user, projectId, update);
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
