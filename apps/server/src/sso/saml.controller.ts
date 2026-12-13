import { randomUUID } from 'node:crypto';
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
  Req,
  Res,
} from '@nestjs/common';
import {
  SAML_AUTH_PATH,
  SAML_PROVIDERS_PATH,
  SamlMetadataUpdateSchema,
  SamlProviderInputSchema,
  SsoProviderSlugSchema,
  SsoStartRequestSchema,
  ssoLoginErrorUrl,
  type Me,
  type SamlProvider,
} from '@app/protocol';
import express, { type Request, type Response } from 'express';
import { sql } from 'kysely';
import { AuditService } from '../audit/audit.service.js';
import { userActor } from '../audit/audit-record.js';
import {
  BodylessMutation,
  browserOrigin,
  CurrentUser,
  Public,
  RawMutation,
} from '../auth/auth.guard.js';
import { setSessionCookie } from '../auth/auth.controller.js';
import { LoginThrottledException } from '../auth/auth.service.js';
import { apiError } from '../common/api-error.js';
import { clientAddress, clientAddressBucket } from '../common/client-address.js';
import { parseInput } from '../common/validation.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db } from '../db/database.js';
import { resourceId } from '../organizations/organization-access.js';
import { importSamlMetadata, SAML_TTL_MS } from './saml-assertion.js';
import { SamlService, samlCallbackUrl, type SamlProviderRow } from './saml.service.js';

const COOKIE = 'orch_saml';
const readForm = express.urlencoded({
  limit: '384kb',
  extended: false,
  parameterLimit: 2,
  inflate: false,
});

function browserToken(request: Request): string | undefined {
  return (request.cookies as Record<string, string> | undefined)?.[COOKIE];
}

function requireOrigin(request: Request, config: AppConfig): string {
  const origin = browserOrigin(request, config.publicOrigin);
  if (!origin) throw apiError(400, 'Set ORCH_PUBLIC_ORIGIN to the public address');
  return origin;
}

function view(origin: string, row: SamlProviderRow): SamlProvider {
  const callbackUrl = samlCallbackUrl(origin, row.slug);
  return {
    id: row.id,
    displayName: row.display_name,
    slug: row.slug,
    organizationId: row.organization_id,
    issuer: row.issuer,
    emailAttribute: row.email_attribute,
    allowedDomains: row.allowed_domains,
    callbackUrl,
    audience: callbackUrl,
  };
}

async function metadata(input: Parameters<typeof importSamlMetadata>[0]) {
  try {
    return await importSamlMetadata(input);
  } catch {
    throw apiError(
      400,
      'Could not import IdP metadata with SAML 2.0 Redirect binding and a signing certificate',
    );
  }
}

/** Administrative settings for instance and organization SAML providers. */
@Controller(SAML_PROVIDERS_PATH)
export class SamlSettingsController {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Lists SAML providers and their SP callback URLs.
   * @param request - HTTP request and audit context.
   * @returns The provider settings and public origin.
   */
  @Get()
  async list(@Req() request: Request) {
    const origin = requireOrigin(request, this.config);
    const providers = await this.db
      .selectFrom('saml_providers')
      .selectAll()
      .orderBy('display_name')
      .orderBy('id')
      .execute();
    return { origin, providers: providers.map((row) => view(origin, row)) };
  }

  /**
   * Imports an IdP and pins its signing certificates.
   * @param user - Authenticated administrator.
   * @param request - HTTP request and audit context.
   * @param body - Untrusted request body.
   * @returns The new provider settings.
   */
  @Post()
  async create(@CurrentUser() user: Me, @Req() request: Request, @Body() body: unknown) {
    const origin = requireOrigin(request, this.config);
    const input = parseInput(SamlProviderInputSchema, body);
    const idp = await metadata(input.metadata);
    const id = randomUUID();
    return this.db.transaction().execute(async (tx) => {
      await sql`select pg_advisory_xact_lock(hashtext('orch.saml.providers'))`.execute(tx);
      const providers = await tx.selectFrom('saml_providers').select('id').limit(20).execute();
      if (providers.length >= 20) throw apiError(409, 'SAML provider limit reached');
      if (input.organizationId !== null) {
        const organization = await tx
          .selectFrom('organizations')
          .select('id')
          .where('id', '=', input.organizationId)
          .forKeyShare()
          .executeTakeFirst();
        if (!organization) throw apiError(404, 'No such organization');
      }
      const row = await tx
        .insertInto('saml_providers')
        .values({
          ...idp,
          id,
          revision: randomUUID(),
          slug: input.slug,
          display_name: input.displayName,
          organization_id: input.organizationId,
          allowed_domains: input.allowedDomains,
          email_attribute: input.emailAttribute,
        })
        .onConflict((conflict) => conflict.column('slug').doNothing())
        .returningAll()
        .executeTakeFirst();
      if (!row) throw apiError(409, 'SAML provider slug is already in use');
      await this.audit.recordIn(tx, {
        action: 'saml.provider_create',
        actor: userActor(user),
        origin: this.audit.origin(request),
        organizationId: row.organization_id,
        target: { kind: 'identity_provider', id },
        outcome: 'success',
      });
      return view(origin, row);
    });
  }

  /**
   * Rotates pins and endpoint for the same issuer, invalidating in-flight requests.
   * @param user - Authenticated administrator.
   * @param request - HTTP request and audit context.
   * @param rawId - Provider UUID.
   * @param body - Untrusted request body.
   * @returns The updated provider settings.
   */
  @Put(':id/metadata')
  async rotate(
    @CurrentUser() user: Me,
    @Req() request: Request,
    @Param('id') rawId: string,
    @Body() body: unknown,
  ) {
    const origin = requireOrigin(request, this.config);
    const id = resourceId(rawId);
    const input = parseInput(SamlMetadataUpdateSchema, body);
    const idp = await metadata(input.metadata);
    return this.db.transaction().execute(async (tx) => {
      const current = await tx
        .selectFrom('saml_providers')
        .select('issuer')
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!current) throw apiError(404, 'No such SAML identity provider');
      if (current.issuer !== idp.issuer) throw apiError(409, 'The IdP issuer must stay the same');
      const row = await tx
        .updateTable('saml_providers')
        .set({ ...idp, revision: randomUUID() })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.recordIn(tx, {
        action: 'saml.provider_update',
        actor: userActor(user),
        origin: this.audit.origin(request),
        organizationId: row.organization_id,
        target: { kind: 'identity_provider', id },
        outcome: 'success',
      });
      return view(origin, row);
    });
  }

  /**
   * Removes the SAML provider and its identity links.
   * @param user - Authenticated administrator.
   * @param request - HTTP request and audit context.
   * @param rawId - Provider UUID.
   */
  @BodylessMutation()
  @Delete(':id')
  @HttpCode(204)
  async remove(@CurrentUser() user: Me, @Req() request: Request, @Param('id') rawId: string) {
    const id = resourceId(rawId);
    await this.db.transaction().execute(async (tx) => {
      const row = await tx
        .deleteFrom('saml_providers')
        .where('id', '=', id)
        .returning('organization_id')
        .executeTakeFirst();
      if (!row) return;
      await this.audit.recordIn(tx, {
        action: 'saml.provider_delete',
        actor: userActor(user),
        origin: this.audit.origin(request),
        organizationId: row.organization_id,
        target: { kind: 'identity_provider', id },
        outcome: 'success',
      });
    });
  }
}

/** Browser start and HTTP-POST assertion consumer endpoints. */
@Controller(SAML_AUTH_PATH)
export class SamlLoginController {
  constructor(
    @Inject(SamlService) private readonly saml: SamlService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Starts an SP-initiated login and writes the cross-site POST binding cookie.
   * @param slug - Provider URL slug.
   * @param body - Untrusted request body.
   * @param request - HTTP request and audit context.
   * @param response - Receives the response headers and body.
   * @returns The IdP login redirect.
   */
  @Public()
  @BodylessMutation()
  @Post(':slug/start')
  @HttpCode(200)
  async start(
    @Param('slug') slug: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const origin = requireOrigin(request, this.config);
    const parsed = SsoProviderSlugSchema.safeParse(slug);
    if (!parsed.success) throw apiError(404, 'No such SAML identity provider');
    const { redirect } = parseInput(SsoStartRequestSchema, body ?? {});
    let result;
    try {
      result = await this.saml.start({
        slug: parsed.data,
        origin,
        redirectPath: redirect ?? '/',
        browserToken: browserToken(request),
        addressKey: clientAddressBucket(clientAddress(request, this.config.trustedProxies)),
      });
    } catch (error) {
      if (error instanceof LoginThrottledException)
        response.setHeader('Retry-After', error.retryAfterSeconds);
      throw error;
    }
    response.cookie(COOKIE, result.browserToken, {
      httpOnly: true,
      secure: true,
      sameSite: 'none',
      path: SAML_AUTH_PATH,
      maxAge: SAML_TTL_MS,
    });
    response.setHeader('Cache-Control', 'no-store');
    return { authorizationUrl: result.authorizationUrl };
  }

  /**
   * Accepts a bounded form from the IdP, then establishes the normal login cookie.
   * @param slug - Provider URL slug.
   * @param request - HTTP request and audit context.
   * @param response - Receives the response headers and body.
   */
  @Public()
  @RawMutation()
  @Post(':slug/callback')
  async callback(@Param('slug') slug: string, @Req() request: Request, @Res() response: Response) {
    const origin = requireOrigin(request, this.config);
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    if (!request.is('application/x-www-form-urlencoded'))
      throw apiError(415, 'Expected SAML form data');
    await new Promise<void>((resolve, reject) => {
      readForm(request, response, (error?: { status?: number }) => {
        if (error) reject(apiError(error.status ?? 400, 'Invalid SAML form data'));
        else resolve();
      });
    });
    const body = request.body as { SAMLResponse?: unknown; RelayState?: unknown };
    const result = await this.saml.callback({
      slug,
      origin,
      auditOrigin: this.audit.origin(request),
      browserToken: browserToken(request),
      responseXml: typeof body.SAMLResponse === 'string' ? body.SAMLResponse : '',
      relayState: typeof body.RelayState === 'string' ? body.RelayState : undefined,
    });
    if (result.kind === 'error') {
      response.redirect(303, `${origin}${ssoLoginErrorUrl(result.code)}`);
      return;
    }
    setSessionCookie(response, { user: result.user, ...result.session }, this.config.cookieSecure);
    response.redirect(303, `${origin}${result.redirectPath}`);
  }
}
