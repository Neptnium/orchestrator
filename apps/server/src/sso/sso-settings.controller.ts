import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import {
  CreateSsoProviderRequestSchema,
  IdSchema,
  type Me,
  SSO_API_PATH,
  type SsoOptions,
  type SsoProvider,
  UpdateSsoProviderRequestSchema,
} from '@app/protocol';
import type { Request, Response } from 'express';
import { parseInput } from '../common/validation.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { BodylessMutation, browserOrigin, CurrentUser } from '../auth/auth.guard.js';
import { ssoError, SsoProvidersService } from './sso-providers.service.js';

/**
 * Throws unless the account is an admin.
 *
 * @param user - The logged-in account.
 * @throws HttpException 403 `admin_required`.
 */
function requireAdmin(user: Me): void {
  if (user.admin !== true) {
    throw ssoError('admin_required', 'Only an admin manages identity providers');
  }
}

/**
 * Reads a provider id from a path.
 *
 * @param id - Path parameter.
 * @returns The id.
 * @throws HttpException 404 `not_found` when it is not a provider id.
 */
function providerIdOf(id: string): string {
  const parsed = IdSchema.safeParse(id);
  if (!parsed.success) throw ssoError('not_found', 'No such identity provider');
  return parsed.data;
}

/**
 * The identity provider settings (docs/protocol.md, "Single sign-on",
 * "Settings routes"): options, list, add, change and remove.
 *
 * @remarks
 * Admin only: any other account gets 403 `admin_required`. Errors are
 * `SsoApiError` bodies. Answers carry `Cache-Control: no-store`. No answer
 * ever carries a client secret.
 */
@Controller(SSO_API_PATH.slice(1))
export class SsoSettingsController {
  constructor(
    @Inject(SsoProvidersService) private readonly providers: SsoProvidersService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * What the settings page needs before it adds a provider.
   *
   * @param user - Authenticated user.
   * @param request - The request, for the server's origin.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns `SsoOptions`.
   * @throws HttpException 403 `admin_required`.
   */
  @Get('options')
  options(
    @CurrentUser() user: Me,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): SsoOptions {
    requireAdmin(user);
    response.setHeader('Cache-Control', 'no-store');
    return {
      publicOrigin: this.origin(request),
      encryptionAvailable: this.providers.encryptionAvailable,
    };
  }

  /**
   * Lists the providers.
   *
   * @param user - Authenticated user.
   * @param request - The request, for the server's origin.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns `SsoProvider[]`, oldest first.
   * @throws HttpException 403 `admin_required`.
   */
  @Get('providers')
  async list(
    @CurrentUser() user: Me,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<SsoProvider[]> {
    requireAdmin(user);
    response.setHeader('Cache-Control', 'no-store');
    return this.providers.list(this.origin(request));
  }

  /**
   * Adds a provider, after reading its discovery document.
   *
   * @param user - Authenticated user.
   * @param body - `CreateSsoProviderRequest`.
   * @param request - The request, for the server's origin.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns 201 with the provider.
   * @throws HttpException 403 `admin_required`, 409 `encryption_key_missing`,
   *   `already_exists` or `limit_reached`, 422 `discovery_failed`, 400 for
   *   an invalid body.
   */
  @Post('providers')
  async create(
    @CurrentUser() user: Me,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<SsoProvider> {
    requireAdmin(user);
    response.setHeader('Cache-Control', 'no-store');
    const input = parseInput(CreateSsoProviderRequestSchema, body);
    return this.audit.audited(
      {
        action: 'sso.provider_create',
        actor: userActor(user),
        target: { kind: 'instance', id: null },
        origin: this.audit.origin(request),
        metadata: { fields: Object.keys(input) },
      },
      () => this.providers.create(user.id, input, this.origin(request)),
      (created) => ({ metadata: { providerId: created.id } }),
    );
  }

  /**
   * Changes a provider's display name, client secret, allowed domains or
   * password login.
   *
   * @param user - Authenticated user.
   * @param id - Provider id.
   * @param body - `UpdateSsoProviderRequest`.
   * @param request - The request, for the server's origin.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns The provider.
   * @throws HttpException 403 `admin_required`, 404 `not_found`, 409
   *   `encryption_key_missing`, 400 for an invalid body.
   */
  @Patch('providers/:id')
  async update(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<SsoProvider> {
    requireAdmin(user);
    response.setHeader('Cache-Control', 'no-store');
    const providerId = providerIdOf(id);
    const input = parseInput(UpdateSsoProviderRequestSchema, body);
    return this.audit.audited(
      {
        action: 'sso.provider_update',
        actor: userActor(user),
        target: { kind: 'instance', id: null },
        origin: this.audit.origin(request),
        metadata: { providerId, fields: Object.keys(input) },
      },
      () => this.providers.update(providerId, input, this.origin(request)),
    );
  }

  /**
   * Removes a provider and its account links (the accounts stay).
   *
   * @param user - Authenticated user.
   * @param id - Provider id.
   * @param request - HTTP request for audit attribution.
   * @throws HttpException 403 `admin_required`, 404 `not_found`.
   */
  @BodylessMutation()
  @Delete('providers/:id')
  @HttpCode(204)
  async remove(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Req() request: Request,
  ): Promise<void> {
    requireAdmin(user);
    const providerId = providerIdOf(id);
    await this.audit.audited(
      {
        action: 'sso.provider_remove',
        actor: userActor(user),
        target: { kind: 'instance', id: null },
        origin: this.audit.origin(request),
        metadata: { providerId },
      },
      () => this.providers.remove(providerId),
    );
  }

  /**
   * Returns the server's browser-facing origin, for callback URLs.
   *
   * @param request - The request.
   * @returns The origin, or an empty string when the host header is unusable.
   */
  private origin(request: Request): string {
    return browserOrigin(request, this.config.publicOrigin) ?? '';
  }
}
