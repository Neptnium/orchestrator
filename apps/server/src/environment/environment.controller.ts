import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Header,
  Inject,
  Param,
  Post,
  Put,
  Req,
  Res,
} from '@nestjs/common';
import {
  type EnvironmentVariable,
  EnvVarNameSchema,
  IdSchema,
  ImportEnvironmentRequestSchema,
  MAX_ENV_NAME_LENGTH,
  type Me,
  PutSecretVariableSchema,
} from '@app/protocol';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { EnvironmentService } from './environment.service.js';

/** A name in a delete path: any name that could exist; an unknown one is 404. */
const StoredNameSchema = z.string().min(1).max(MAX_ENV_NAME_LENGTH);

/**
 * The Environment tab's routes (docs/protocol.md, "Environment"). Every
 * route requires a login session and answers `Cache-Control: no-store`.
 * No route answers a value: the browser sends values and gets names back.
 * Each change is recorded in the audit log, by name, never with its value.
 */
@Controller('api/projects')
export class EnvironmentController {
  constructor(
    @Inject(EnvironmentService) private readonly environment: EnvironmentService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Lists the project's variables, without values.
   *
   * @param user - Authenticated user.
   * @param id - Project id.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns `EnvironmentVariable[]`, by name.
   */
  @Get(':id/environment')
  list(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<EnvironmentVariable[]> {
    response.setHeader('Cache-Control', 'no-store');
    return this.environment.list(user, parseInput(IdSchema, id));
  }

  /**
   * Creates a variable (201) or replaces its value (200).
   *
   * @param user - Authenticated user.
   * @param id - Project id.
   * @param name - Variable name (`EnvVarNameSchema`: a shell name, not reserved).
   * @param body - A write-only value or external reference.
   * @param request - The request, for the audit log.
   * @param response - Receives the status and `Cache-Control: no-store`.
   * @returns The variable, without its value.
   */
  @Put(':id/environment/:name')
  async put(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('name') name: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<EnvironmentVariable> {
    response.setHeader('Cache-Control', 'no-store');
    const input = parseInput(PutSecretVariableSchema, body);
    const projectId = parseInput(IdSchema, id);
    const variable = parseInput(EnvVarNameSchema, name);
    const result = await this.audit.audited(
      {
        action: 'environment.variable_set',
        actor: userActor(user),
        target: { kind: 'project', id: projectId },
        origin: this.audit.origin(request),
        metadata: { name: variable },
      },
      () => this.environment.put(user, projectId, variable, input),
      (done) => ({ metadata: { created: done.created } }),
    );
    response.status(result.created ? 201 : 200);
    return result.variable;
  }

  /**
   * Lists shared variables visible to members of the project's organization.
   *
   * @param user - Authenticated user.
   * @param id - Project UUID.
   * @returns Organization variable summaries.
   */
  @Get(':id/environment/inherited')
  @Header('Cache-Control', 'no-store')
  inherited(@CurrentUser() user: Me, @Param('id') id: string): Promise<EnvironmentVariable[]> {
    return this.environment.inherited(user, parseInput(IdSchema, id));
  }

  /**
   * Creates or replaces several variables in one transaction ("Paste .env").
   *
   * @param user - Authenticated user.
   * @param id - Project id.
   * @param body - `ImportEnvironmentRequest`.
   * @param request - The request, for the audit log.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns Every variable after the import, without values.
   */
  @Post(':id/environment/import')
  @HttpCode(200)
  import(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<EnvironmentVariable[]> {
    response.setHeader('Cache-Control', 'no-store');
    const { variables } = parseInput(ImportEnvironmentRequestSchema, body);
    const projectId = parseInput(IdSchema, id);
    return this.audit.audited(
      {
        action: 'environment.import',
        actor: userActor(user),
        target: { kind: 'project', id: projectId },
        origin: this.audit.origin(request),
        metadata: { names: variables.map((variable) => variable.name) },
      },
      () => this.environment.import(user, projectId, variables),
    );
  }

  /**
   * Deletes a variable.
   *
   * @param user - Authenticated user.
   * @param id - Project id.
   * @param name - Variable name.
   * @param request - The request, for the audit log.
   * @param response - Receives `Cache-Control: no-store`.
   */
  @BodylessMutation()
  @Delete(':id/environment/:name')
  @HttpCode(204)
  async remove(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('name') name: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    response.setHeader('Cache-Control', 'no-store');
    const projectId = parseInput(IdSchema, id);
    const variable = parseInput(StoredNameSchema, name);
    await this.audit.audited(
      {
        action: 'environment.variable_delete',
        actor: userActor(user),
        target: { kind: 'project', id: projectId },
        origin: this.audit.origin(request),
        metadata: { name: variable },
      },
      () => this.environment.remove(user, projectId, variable),
    );
  }
}
