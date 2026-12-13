import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpException,
  Inject,
  Param,
  Put,
  Res,
} from '@nestjs/common';
import {
  IdSchema,
  type Me,
  MODEL_API_KEY_HTTP_STATUS,
  type ModelApiKey,
  type ModelApiKeyErrorCode,
  ModelApiKeyInputSchema,
  type ModelApiKeyList,
  type ModelGatewayApi,
  ModelGatewayApiSchema,
} from '@app/protocol';
import type { Response } from 'express';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { apiError } from '../common/api-error.js';
import {
  ModelApiKeyEncryptionMissingError,
  ModelApiKeysService,
} from './model-api-keys.service.js';

/**
 * Builds an error of the API key routes.
 *
 * @param code - The `ModelApiKeyErrorCode`.
 * @param message - Text for the admin; never quotes a key.
 * @returns The exception to throw.
 */
function keyError(code: ModelApiKeyErrorCode, message: string): HttpException {
  return apiError(MODEL_API_KEY_HTTP_STATUS[code], message, { code });
}

/**
 * The admin routes of the users' API keys (docs/protocol.md, "Model
 * gateway", "API keys"): list, store, remove.
 *
 * @remarks
 * Admin only (`admin_required` otherwise), like source control connections;
 * the agent accounts page (Q2) will let each user manage their own. A key is
 * write-only: no answer ever holds its value. Answers carry
 * `Cache-Control: no-store`.
 */
@Controller('api/admin/users/:userId/model-api-keys')
export class ModelApiKeysController {
  constructor(@Inject(ModelApiKeysService) private readonly keys: ModelApiKeysService) {}

  /**
   * Lists a user's keys.
   *
   * @param user - Authenticated user, an admin.
   * @param userId - The user whose keys to list.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns `ModelApiKeyList`.
   * @throws HttpException `admin_required` or `not_found`.
   */
  @Get()
  async list(
    @CurrentUser() user: Me,
    @Param('userId') userId: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ModelApiKeyList> {
    response.setHeader('Cache-Control', 'no-store');
    const id = await this.subject(user, userId);
    return { userId: id, keys: await this.keys.list(id) };
  }

  /**
   * Stores or replaces a user's key for one API.
   *
   * @param user - Authenticated user, an admin.
   * @param userId - The key's owner.
   * @param api - `anthropic` or `openai`.
   * @param body - `ModelApiKeyInput`.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns The stored key, without its value.
   * @throws HttpException `admin_required`, `not_found`, `invalid_request` or
   *   `encryption_key_missing`.
   */
  @Put(':api')
  async put(
    @CurrentUser() user: Me,
    @Param('userId') userId: string,
    @Param('api') api: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ModelApiKey> {
    response.setHeader('Cache-Control', 'no-store');
    const id = await this.subject(user, userId);
    const which = apiOf(api);
    const input = ModelApiKeyInputSchema.safeParse(body);
    if (!input.success) {
      throw keyError(
        'invalid_request',
        'apiKey must be 8 to 4096 printable characters, without spaces',
      );
    }
    try {
      return await this.keys.put(id, which, input.data.apiKey);
    } catch (error) {
      if (error instanceof ModelApiKeyEncryptionMissingError) {
        throw keyError(
          'encryption_key_missing',
          'Set ORCH_ENVIRONMENT_KEY on the server to store API keys',
        );
      }
      throw error;
    }
  }

  /**
   * Removes a user's key for one API.
   *
   * @param user - Authenticated user, an admin.
   * @param userId - The key's owner.
   * @param api - `anthropic` or `openai`.
   * @param response - Receives `Cache-Control: no-store`.
   * @throws HttpException `admin_required`, `invalid_request`, or `not_found`
   *   (no such user, or no key).
   */
  @Delete(':api')
  @BodylessMutation()
  @HttpCode(204)
  async remove(
    @CurrentUser() user: Me,
    @Param('userId') userId: string,
    @Param('api') api: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    response.setHeader('Cache-Control', 'no-store');
    const id = await this.subject(user, userId);
    if (!(await this.keys.remove(id, apiOf(api)))) {
      throw keyError('not_found', 'No API key for this API');
    }
  }

  /**
   * Checks the caller and the user a route is about.
   *
   * @param user - Authenticated user.
   * @param userId - Path parameter.
   * @returns The user's id.
   * @throws HttpException `admin_required`, or `not_found` for an unknown user.
   */
  private async subject(user: Me, userId: string): Promise<string> {
    if (user.admin !== true) throw keyError('admin_required', 'Only an admin manages API keys');
    const id = IdSchema.safeParse(userId);
    if (!id.success || !(await this.keys.userExists(id.data))) {
      throw keyError('not_found', 'No such user');
    }
    return id.data;
  }
}

/**
 * Reads the API of a path.
 *
 * @param api - Path parameter.
 * @returns The API.
 * @throws HttpException `invalid_request` when it is not one.
 */
function apiOf(api: string): ModelGatewayApi {
  const parsed = ModelGatewayApiSchema.safeParse(api);
  if (!parsed.success) throw keyError('invalid_request', 'The API is anthropic or openai');
  return parsed.data;
}
