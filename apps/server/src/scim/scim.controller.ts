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
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import {
  IdSchema,
  scimPath,
  ScimRoleMappingsSchema,
  SsoAllowedDomainsSchema,
  type Me,
} from '@app/protocol';
import type { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { AuditService } from '../audit/audit.service.js';
import {
  BodylessMutation,
  browserOrigin,
  CurrentUser,
  Public,
  RawMutation,
} from '../auth/auth.guard.js';
import { apiError } from '../common/api-error.js';
import { parseInput } from '../common/validation.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { resourceId } from '../organizations/organization-access.js';
import { SCIM_MEDIA_TYPE, SCIM_SCHEMA, ScimError, scimListInput } from './scim-protocol.js';
import { ScimService } from './scim.service.js';

function scope(request: Request, organizationId: string, config: AppConfig, audit: AuditService) {
  const origin = browserOrigin(request, config.publicOrigin);
  if (!origin) throw apiError(400, 'Set ORCH_PUBLIC_ORIGIN to the public address');
  return {
    organizationId,
    base: `${origin}${scimPath(organizationId)}`,
    origin: audit.origin(request),
    authorization: request.headers.authorization,
  };
}

function resourceKind(kind: string) {
  switch (kind.toLowerCase()) {
    case 'users':
      return 'Users' as const;
    case 'groups':
      return 'Groups' as const;
    default:
      throw new ScimError(404, 'Resource type not found');
  }
}

function scimId(id: string) {
  const parsed = IdSchema.safeParse(id);
  if (!parsed.success) throw new ScimError(404, 'Resource not found');
  return parsed.data.toLowerCase();
}

/** Organization provisioning controls, accessible by owners and instance admins. */
@Controller('api/organizations/:id/provisioning')
export class ScimSettingsController {
  constructor(
    @Inject(ScimService) private readonly scim: ScimService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Reports the SCIM service URL, whether its credential is active and group mappings.
   * @param rawId - Organization UUID.
   * @param request - HTTP request and audit context.
   * @returns The service URL and settings.
   */
  @Get()
  async settings(@Param('id') rawId: string, @Req() request: Request) {
    const id = resourceId(rawId);
    return {
      ...(await this.scim.settings(id)),
      url: scope(request, id, this.config, this.audit).base,
    };
  }

  /**
   * Issues a fresh credential, replacing the previous one, and returns it once.
   * @param id - Organization UUID.
   * @param user - Authenticated administrator.
   * @param request - HTTP request and audit context.
   * @param response - Receives the response headers and body.
   * @returns The newly issued credential.
   */
  @BodylessMutation()
  @Post('credential')
  async issue(
    @Param('id') id: string,
    @CurrentUser() user: Me,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    return {
      token: await this.scim.credential(
        scope(request, resourceId(id), this.config, this.audit),
        user,
        true,
      ),
    };
  }

  /**
   * Revokes the organization's bearer credential.
   * @param id - Organization UUID.
   * @param user - Authenticated administrator.
   * @param request - HTTP request and audit context.
   */
  @BodylessMutation()
  @Delete('credential')
  @HttpCode(204)
  async revoke(@Param('id') id: string, @CurrentUser() user: Me, @Req() request: Request) {
    await this.scim.credential(
      scope(request, resourceId(id), this.config, this.audit),
      user,
      false,
    );
  }

  /**
   * Replaces group mappings and updates the roles of the users they affect.
   * @param id - Organization UUID.
   * @param user - Authenticated administrator.
   * @param request - HTTP request and audit context.
   * @param body - Untrusted request body.
   */
  @Put('role-mappings')
  @HttpCode(204)
  async mappings(
    @Param('id') id: string,
    @CurrentUser() user: Me,
    @Req() request: Request,
    @Body() body: unknown,
  ) {
    await this.scim.setMappings(
      scope(request, resourceId(id), this.config, this.audit),
      user,
      parseInput(ScimRoleMappingsSchema, body),
    );
  }
  /**
   * Sets the organization's provisioning email domains.
   * @param id - Organization UUID.
   * @param user - Authenticated instance administrator.
   * @param request - HTTP request and audit context.
   * @param body - List of exact email domains.
   */
  @Put('allowed-domains')
  @HttpCode(204)
  async domains(
    @Param('id') id: string,
    @CurrentUser() user: Me,
    @Req() request: Request,
    @Body() body: unknown,
  ) {
    await this.scim.setAllowedDomains(
      scope(request, resourceId(id), this.config, this.audit),
      user,
      parseInput(SsoAllowedDomainsSchema, body),
    );
  }
}

/** SCIM HTTP endpoints. The directory's bearer credential authenticates these routes. */
@Public()
@Controller('api/scim/v2/:id')
export class ScimController {
  constructor(
    @Inject(ScimService) private readonly scim: ScimService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Returns supported SCIM capabilities.
   * @param request - HTTP request and audit context.
   * @param response - Receives the response headers and body.
   * @param organizationId - Organization named in the service URL.
   */
  @Get('ServiceProviderConfig')
  async configInfo(
    @Req() request: Request,
    @Res() response: Response,
    @Param('id') organizationId: string,
  ) {
    await this.respond(response, 200, async () =>
      this.scim.discover(scope(request, scimId(organizationId), this.config, this.audit)),
    );
  }

  /**
   * Lists a page of Users or Groups.
   * @param request - HTTP request and audit context.
   * @param response - Receives the response headers and body.
   * @param organizationId - Organization named in the service URL.
   * @param rawKind - Resource collection name from the URL.
   * @param query - Collection filter and pagination.
   */
  @Get(':kind')
  async list(
    @Req() request: Request,
    @Res() response: Response,
    @Param('id') organizationId: string,
    @Param('kind') rawKind: string,
    @Query() query: Record<string, unknown>,
  ) {
    await this.respond(response, 200, async () => {
      const kind = resourceKind(rawKind);
      const fields =
        kind === 'Users'
          ? ['userName', 'externalId', 'id', 'emails.value']
          : ['displayName', 'externalId', 'id'];
      return this.scim.list(
        scope(request, scimId(organizationId), this.config, this.audit),
        kind,
        scimListInput(query, fields),
      );
    });
  }

  /**
   * Reads a single User or Group.
   * @param request - HTTP request and audit context.
   * @param response - Receives the response headers and body.
   * @param organizationId - Organization named in the service URL.
   * @param rawKind - Resource collection name from the URL.
   * @param id - Directory resource UUID.
   */
  @Get(':kind/:resourceId')
  async get(
    @Req() request: Request,
    @Res() response: Response,
    @Param('id') organizationId: string,
    @Param('kind') rawKind: string,
    @Param('resourceId') id: string,
  ) {
    await this.respond(response, 200, async () =>
      this.scim.get(
        scope(request, scimId(organizationId), this.config, this.audit),
        resourceKind(rawKind),
        scimId(id),
      ),
    );
  }

  /**
   * Creates a User or Group.
   * @param request - HTTP request and audit context.
   * @param response - Receives the response headers and body.
   * @param organizationId - Organization named in the service URL.
   * @param rawKind - Resource collection name from the URL.
   * @param body - Untrusted request body.
   */
  @RawMutation()
  @Post(':kind')
  async create(
    @Req() request: Request,
    @Res() response: Response,
    @Param('id') organizationId: string,
    @Param('kind') rawKind: string,
    @Body() body: unknown,
  ) {
    await this.write(request, response, organizationId, rawKind, 'POST', randomUUID(), body);
  }

  /**
   * Replaces a User or Group.
   * @param request - HTTP request and audit context.
   * @param response - Receives the response headers and body.
   * @param organizationId - Organization named in the service URL.
   * @param rawKind - Resource collection name from the URL.
   * @param id - Directory resource UUID.
   * @param body - Untrusted request body.
   */
  @RawMutation()
  @Put(':kind/:resourceId')
  async replace(
    @Req() request: Request,
    @Res() response: Response,
    @Param('id') organizationId: string,
    @Param('kind') rawKind: string,
    @Param('resourceId') id: string,
    @Body() body: unknown,
  ) {
    await this.write(request, response, organizationId, rawKind, 'PUT', id, body);
  }

  /**
   * Applies a SCIM PatchOp to a User or Group.
   * @param request - HTTP request and audit context.
   * @param response - Receives the response headers and body.
   * @param organizationId - Organization named in the service URL.
   * @param rawKind - Resource collection name from the URL.
   * @param id - Directory resource UUID.
   * @param body - Untrusted request body.
   */
  @RawMutation()
  @Patch(':kind/:resourceId')
  async patch(
    @Req() request: Request,
    @Res() response: Response,
    @Param('id') organizationId: string,
    @Param('kind') rawKind: string,
    @Param('resourceId') id: string,
    @Body() body: unknown,
  ) {
    await this.write(request, response, organizationId, rawKind, 'PATCH', id, body);
  }

  /**
   * Deprovisions a User or deletes a Group.
   * @param request - HTTP request and audit context.
   * @param response - Receives the response headers and body.
   * @param organizationId - Organization named in the service URL.
   * @param rawKind - Resource collection name from the URL.
   * @param id - Directory resource UUID.
   */
  @RawMutation()
  @Delete(':kind/:resourceId')
  async remove(
    @Req() request: Request,
    @Res() response: Response,
    @Param('id') organizationId: string,
    @Param('kind') rawKind: string,
    @Param('resourceId') id: string,
  ) {
    await this.write(request, response, organizationId, rawKind, 'DELETE', id, undefined);
  }

  private async write(
    request: Request,
    response: Response,
    organizationId: string,
    rawKind: string,
    method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    rawId: string,
    body: unknown,
  ) {
    await this.respond(
      response,
      method === 'POST' ? 201 : method === 'DELETE' ? 204 : 200,
      async () => {
        if (method !== 'DELETE' && !request.is([SCIM_MEDIA_TYPE, 'application/json'])) {
          throw new ScimError(415, 'Expected SCIM JSON');
        }
        const directory = scope(request, scimId(organizationId), this.config, this.audit);
        const kind = resourceKind(rawKind);
        const id = scimId(rawId);
        const result = await this.scim.mutate(directory, kind, method, id, body);
        if (method === 'POST') response.location(`${directory.base}/${kind}/${id}`);
        return result;
      },
    );
  }

  private async respond(response: Response, status: number, operation: () => Promise<unknown>) {
    response.setHeader('Cache-Control', 'no-store');
    try {
      const result = await operation();
      if (status === 204) response.status(204).end();
      else response.status(status).type(SCIM_MEDIA_TYPE).json(result);
    } catch (error) {
      if (!(error instanceof ScimError)) throw error;
      if (error.status === 401) response.setHeader('WWW-Authenticate', 'Bearer');
      response
        .status(error.status)
        .type(SCIM_MEDIA_TYPE)
        .json({
          schemas: [SCIM_SCHEMA.error],
          status: String(error.status),
          detail: error.message,
          ...(error.scimType === undefined ? {} : { scimType: error.scimType }),
        });
    }
  }
}
