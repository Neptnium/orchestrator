import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Res,
} from '@nestjs/common';
import {
  type EnvironmentVariable,
  EnvVarNameSchema,
  IdSchema,
  ImportEnvironmentRequestSchema,
  MAX_ENV_NAME_LENGTH,
  type Me,
  PutEnvironmentVariableRequestSchema,
} from '@app/protocol';
import type { Response } from 'express';
import { z } from 'zod';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { EnvironmentService } from './environment.service.js';

/** A name in a delete path: any name that could exist; an unknown one is 404. */
const StoredNameSchema = z.string().min(1).max(MAX_ENV_NAME_LENGTH);

/**
 * The Environment tab's routes (docs/protocol.md, "Environment"). Every
 * route requires a login session and answers `Cache-Control: no-store`.
 * No route answers a value: the browser sends values and gets names back.
 */
@Controller('api/projects')
export class EnvironmentController {
  constructor(@Inject(EnvironmentService) private readonly environment: EnvironmentService) {}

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
   * @param body - `PutEnvironmentVariableRequest`.
   * @param response - Receives the status and `Cache-Control: no-store`.
   * @returns The variable, without its value.
   */
  @Put(':id/environment/:name')
  async put(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('name') name: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<EnvironmentVariable> {
    response.setHeader('Cache-Control', 'no-store');
    const { value } = parseInput(PutEnvironmentVariableRequestSchema, body);
    const result = await this.environment.put(
      user,
      parseInput(IdSchema, id),
      parseInput(EnvVarNameSchema, name),
      value,
    );
    response.status(result.created ? 201 : 200);
    return result.variable;
  }

  /**
   * Creates or replaces several variables in one transaction ("Paste .env").
   *
   * @param user - Authenticated user.
   * @param id - Project id.
   * @param body - `ImportEnvironmentRequest`.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns Every variable after the import, without values.
   */
  @Post(':id/environment/import')
  @HttpCode(200)
  import(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<EnvironmentVariable[]> {
    response.setHeader('Cache-Control', 'no-store');
    const { variables } = parseInput(ImportEnvironmentRequestSchema, body);
    return this.environment.import(user, parseInput(IdSchema, id), variables);
  }

  /**
   * Deletes a variable.
   *
   * @param user - Authenticated user.
   * @param id - Project id.
   * @param name - Variable name.
   * @param response - Receives `Cache-Control: no-store`.
   */
  @BodylessMutation()
  @Delete(':id/environment/:name')
  @HttpCode(204)
  async remove(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('name') name: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    response.setHeader('Cache-Control', 'no-store');
    await this.environment.remove(
      user,
      parseInput(IdSchema, id),
      parseInput(StoredNameSchema, name),
    );
  }
}
