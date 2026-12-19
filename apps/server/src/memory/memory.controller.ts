import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpException,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import {
  IdSchema,
  MemoryEntryInputSchema,
  MemoryEntryPatchSchema,
  MemoryListQuerySchema,
  MemoryToolRequestSchema,
  OrganizationMemoryPolicySchema,
  ProjectMemorySettingsInputSchema,
  RUNNER_AUTH_HTTP_STATUS,
  type Me,
  type MemoryEntry,
  type MemoryList,
  type MemoryToolResult,
  type OrganizationMemoryPolicy,
  type ProjectMemorySettings,
} from '@app/protocol';
import type { Request } from 'express';
import { AuditService } from '../audit/audit.service.js';
import { BodylessMutation, CurrentUser, Public } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { SandboxesService } from '../sandboxes/sandboxes.service.js';
import { MemoryService } from './memory.service.js';

/** People's list of project memory, across the projects they may read. */
@Controller('api/memory')
export class MemoryController {
  constructor(@Inject(MemoryService) private readonly memory: MemoryService) {}

  /**
   * Lists entries.
   * @param user - Signed-in caller.
   * @param query - Filters ({@link MemoryListQuerySchema}).
   * @returns The entries and the pending proposals count.
   */
  @Get()
  @Header('Cache-Control', 'no-store')
  list(@CurrentUser() user: Me, @Query() query: unknown): Promise<MemoryList> {
    return this.memory.list(user, parseInput(MemoryListQuerySchema, query));
  }
}

/** A project's memory entries and setting. */
@Controller('api/projects/:id/memory')
export class ProjectMemoryController {
  constructor(
    @Inject(MemoryService) private readonly memory: MemoryService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Reads the project's memory setting.
   * @param user - Signed-in caller.
   * @param id - Project.
   * @returns The setting, ceiling and effective mode.
   */
  @Get('settings')
  @Header('Cache-Control', 'no-store')
  settings(@CurrentUser() user: Me, @Param('id') id: string): Promise<ProjectMemorySettings> {
    return this.memory.settings(user, parseInput(IdSchema, id));
  }

  /**
   * Sets the project's memory mode.
   * @param user - Signed-in caller.
   * @param request - HTTP request, for the audit origin.
   * @param id - Project.
   * @param body - New mode.
   * @returns The new settings.
   */
  @Put('settings')
  setMode(
    @CurrentUser() user: Me,
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<ProjectMemorySettings> {
    return this.memory.setMode(
      user,
      parseInput(IdSchema, id),
      parseInput(ProjectMemorySettingsInputSchema, body).mode,
      this.audit.origin(request),
    );
  }

  /**
   * Adds a person's entry.
   * @param user - Signed-in caller.
   * @param request - HTTP request, for the audit origin.
   * @param id - Project.
   * @param body - Entry.
   * @returns The entry.
   */
  @Post()
  create(
    @CurrentUser() user: Me,
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<MemoryEntry> {
    return this.memory.create(
      user,
      parseInput(IdSchema, id),
      parseInput(MemoryEntryInputSchema, body),
      this.audit.origin(request),
    );
  }

  /**
   * Edits, pins, accepts, archives or restores an entry.
   * @param user - Signed-in caller.
   * @param request - HTTP request, for the audit origin.
   * @param id - Project.
   * @param entryId - Entry.
   * @param body - Change.
   * @returns The entry.
   */
  @Patch(':entryId')
  update(
    @CurrentUser() user: Me,
    @Req() request: Request,
    @Param('id') id: string,
    @Param('entryId') entryId: string,
    @Body() body: unknown,
  ): Promise<MemoryEntry> {
    return this.memory.update(
      user,
      parseInput(IdSchema, id),
      parseInput(IdSchema, entryId),
      parseInput(MemoryEntryPatchSchema, body),
      this.audit.origin(request),
    );
  }

  /**
   * Deletes an entry (rejects a proposal).
   * @param user - Signed-in caller.
   * @param request - HTTP request, for the audit origin.
   * @param id - Project.
   * @param entryId - Entry.
   */
  @Delete(':entryId')
  @BodylessMutation()
  @HttpCode(204)
  async remove(
    @CurrentUser() user: Me,
    @Req() request: Request,
    @Param('id') id: string,
    @Param('entryId') entryId: string,
  ): Promise<void> {
    await this.memory.remove(
      user,
      parseInput(IdSchema, id),
      parseInput(IdSchema, entryId),
      this.audit.origin(request),
    );
  }
}

/** An organization's memory ceiling. */
@Controller('api/organizations/:id/memory/policy')
export class OrganizationMemoryController {
  constructor(
    @Inject(MemoryService) private readonly memory: MemoryService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Reads the ceiling.
   * @param user - Signed-in caller.
   * @param id - Organization.
   * @returns The policy.
   */
  @Get()
  @Header('Cache-Control', 'no-store')
  policy(@CurrentUser() user: Me, @Param('id') id: string): Promise<OrganizationMemoryPolicy> {
    return this.memory.policy(user, parseInput(IdSchema, id));
  }

  /**
   * Sets the ceiling.
   * @param user - Signed-in caller.
   * @param request - HTTP request, for the audit origin.
   * @param id - Organization.
   * @param body - New policy.
   * @returns The policy.
   */
  @Put()
  setPolicy(
    @CurrentUser() user: Me,
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<OrganizationMemoryPolicy> {
    return this.memory.setPolicy(
      user,
      parseInput(IdSchema, id),
      parseInput(OrganizationMemoryPolicySchema, body),
      this.audit.origin(request),
    );
  }
}

/** The runner-token route of the agent command (`orch-memory`). */
@Public()
@Controller('api/runner/sessions/:sessionId/memory')
export class RunnerMemoryController {
  constructor(
    @Inject(SandboxesService) private readonly sandboxes: SandboxesService,
    @Inject(MemoryService) private readonly memory: MemoryService,
  ) {}

  /**
   * Adds, searches or lists the session's project memory.
   * @param request - HTTP request with the runner's bearer token.
   * @param sessionId - Session attached to the runner's sandbox.
   * @param body - The command's request.
   * @returns The answer.
   */
  @Post()
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  async request(
    @Req() request: Request,
    @Param('sessionId') sessionId: string,
    @Body() body: unknown,
  ): Promise<MemoryToolResult> {
    const auth = await this.sandboxes.authorizeRunner(request, 'events');
    if (!auth.ok) {
      throw new HttpException('Invalid runner credentials', RUNNER_AUTH_HTTP_STATUS[auth.code]);
    }
    return this.memory.runnerRequest(
      auth.grant,
      parseInput(IdSchema, sessionId),
      parseInput(MemoryToolRequestSchema, body),
    );
  }
}
