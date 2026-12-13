import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Put,
  Req,
} from '@nestjs/common';
import {
  type EnvironmentVariable,
  EnvVarNameSchema,
  IdSchema,
  type Me,
  PutSecretVariableSchema,
} from '@app/protocol';
import type { Request } from 'express';
import { AuditService } from '../audit/audit.service.js';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { OrganizationSecretsService } from './organization-secrets.service.js';

/** Lists and manages write-only variables shared by the organization's projects. */
@Controller('api/organizations/:id/secrets')
export class OrganizationSecretsController {
  constructor(
    @Inject(OrganizationSecretsService) private readonly variables: OrganizationSecretsService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Lists shared variable names and status.
   *
   * @param user - Authenticated user.
   * @param id - Organization UUID.
   * @returns Browser-safe variable summaries.
   */
  @Get()
  @Header('Cache-Control', 'no-store')
  list(@CurrentUser() user: Me, @Param('id') id: string): Promise<EnvironmentVariable[]> {
    return this.variables.list(user, parseInput(IdSchema, id));
  }

  /**
   * Creates or replaces a shared variable.
   *
   * @param user - Authenticated user.
   * @param id - Organization UUID.
   * @param name - Environment variable name.
   * @param body - Write-only value or external reference.
   * @param request - HTTP request for the audit origin.
   * @returns The variable's summary.
   */
  @Put(':name')
  @Header('Cache-Control', 'no-store')
  put(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('name') name: string,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<EnvironmentVariable> {
    return this.variables.put(
      user,
      parseInput(IdSchema, id),
      parseInput(EnvVarNameSchema, name),
      parseInput(PutSecretVariableSchema, body),
      this.audit.origin(request),
    );
  }

  /**
   * Deletes a shared variable.
   *
   * @param user - Authenticated user.
   * @param id - Organization UUID.
   * @param name - Environment variable name.
   * @param request - HTTP request for the audit origin.
   * @returns A promise that resolves after deletion.
   */
  @BodylessMutation()
  @Delete(':name')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  remove(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('name') name: string,
    @Req() request: Request,
  ): Promise<void> {
    return this.variables.remove(
      user,
      parseInput(IdSchema, id),
      parseInput(EnvVarNameSchema, name),
      this.audit.origin(request),
    );
  }
}
