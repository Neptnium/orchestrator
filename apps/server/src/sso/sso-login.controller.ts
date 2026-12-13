import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import {
  SSO_FLOW_TTL_MS,
  SSO_LOGIN_OPTIONS_PATH,
  ssoLoginErrorUrl,
  type SsoLoginOptions,
  SsoProviderSlugSchema,
  type SsoStart,
  SsoStartRequestSchema,
} from '@app/protocol';
import type { Request, Response } from 'express';
import { ANONYMOUS_ACTOR, repeatableRefusal, userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import { clientAddress, clientAddressBucket } from '../common/client-address.js';
import { parseInput } from '../common/validation.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { setSessionCookie } from '../auth/auth.controller.js';
import { BodylessMutation, browserOrigin, Public } from '../auth/auth.guard.js';
import { LoginThrottledException } from '../auth/auth.service.js';
import { type SsoCallbackQuery, SsoLoginService } from './sso-login.service.js';
import { DATABASE, type Db } from '../db/database.js';
import { SsoProvidersService } from './sso-providers.service.js';

/**
 * Name of the HTTP-only cookie that binds a sign-in to the browser that
 * started it (its SHA-256 is stored with the sign-in).
 */
export const SSO_BROWSER_COOKIE = 'orch_sso';

/**
 * Reads a single query value.
 *
 * @param value - A query parameter as Express parses it.
 * @returns The text, or undefined when absent or repeated.
 */
function single(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 4096 ? value : undefined;
}

/**
 * The sign-in routes (docs/protocol.md, "Single sign-on"): the providers the
 * login page offers, starting a sign-in, and each provider's callback. None
 * needs a login.
 */
@Controller(SSO_LOGIN_OPTIONS_PATH.slice(1))
export class SsoLoginController {
  constructor(
    @Inject(SsoLoginService) private readonly login: SsoLoginService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(SsoProvidersService) private readonly providers: SsoProvidersService,
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * The providers of the login page's buttons.
   *
   * @param response - Receives `Cache-Control: no-store`.
   * @returns `SsoLoginOptions`.
   */
  @Public()
  @Get()
  async options(@Res({ passthrough: true }) response: Response): Promise<SsoLoginOptions> {
    response.setHeader('Cache-Control', 'no-store');
    const [oidc, saml] = await Promise.all([
      this.providers.loginProviders(),
      this.db
        .selectFrom('saml_providers')
        .select(['slug', 'display_name as displayName'])
        .orderBy('display_name')
        .orderBy('id')
        .execute(),
    ]);
    return {
      providers: [...oidc, ...saml.map((provider) => ({ ...provider, saml: true as const }))],
    };
  }

  /**
   * Starts a sign-in: stores it and answers the provider's authorization
   * URL, and sets the browser binding cookie (HTTP-only, `SameSite=Lax`, so
   * the browser sends it back on the provider's top-level redirect).
   *
   * @param slug - The provider's slug.
   * @param body - `{ redirect? }`, or empty.
   * @param request - Express request (client address, origin, cookie).
   * @param response - Receives the cookie.
   * @returns `SsoStart`.
   * @throws HttpException 404 unknown provider, 409 no encryption key, 502
   *   provider unreachable, 400 when the server's origin is unknown.
   * @throws LoginThrottledException with status 429 and a Retry-After header.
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
  ): Promise<SsoStart> {
    const parsedSlug = SsoProviderSlugSchema.safeParse(slug);
    if (!parsedSlug.success) throw apiError(HttpStatus.NOT_FOUND, 'No such identity provider');
    const { redirect } = parseInput(SsoStartRequestSchema, body ?? {});
    const origin = browserOrigin(request, this.config.publicOrigin);
    if (origin === null) {
      throw apiError(
        HttpStatus.BAD_REQUEST,
        'The server cannot tell its own address: set ORCH_PUBLIC_ORIGIN',
      );
    }
    let started;
    try {
      started = await this.login.start({
        slug: parsedSlug.data,
        redirectPath: redirect ?? '/',
        addressKey: clientAddressBucket(clientAddress(request, this.config.trustedProxies)),
        origin,
        browserToken: (request.cookies as Record<string, string> | undefined)?.[SSO_BROWSER_COOKIE],
      });
    } catch (error) {
      if (error instanceof LoginThrottledException) {
        response.setHeader('Retry-After', error.retryAfterSeconds);
      }
      throw error;
    }
    response.cookie(SSO_BROWSER_COOKIE, started.browserToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure: this.config.cookieSecure,
      path: SSO_LOGIN_OPTIONS_PATH,
      maxAge: SSO_FLOW_TTL_MS,
    });
    response.setHeader('Cache-Control', 'no-store');
    return { authorizationUrl: started.authorizationUrl };
  }

  /**
   * A provider's callback: completes the sign-in, sets the session cookie
   * like a password login, and redirects (303) to the path the sign-in was
   * started for; on failure, to the login page with `?sso_error=`.
   *
   * @param slug - The provider's slug.
   * @param query - `code`, `state` and `iss`, or `error` and `state`.
   * @param request - Express request (origin, cookie).
   * @param response - Receives the cookie and the redirect.
   */
  @Public()
  @Get(':slug/callback')
  async callback(
    @Param('slug') slug: string,
    @Query() query: Record<string, unknown>,
    @Req() request: Request,
    @Res() response: Response,
  ): Promise<void> {
    const origin = browserOrigin(request, this.config.publicOrigin) ?? '';
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    const parsedSlug = SsoProviderSlugSchema.safeParse(slug);
    if (!parsedSlug.success) {
      response.redirect(303, `${origin}${ssoLoginErrorUrl('provider_removed')}`);
      return;
    }
    const callbackQuery: SsoCallbackQuery = {
      code: single(query.code),
      state: single(query.state),
      error: single(query.error),
      iss: single(query.iss),
    };
    const result = await this.login.callback(
      parsedSlug.data,
      callbackQuery,
      (request.cookies as Record<string, string> | undefined)?.[SSO_BROWSER_COOKIE],
    );
    const auditOrigin = this.audit.origin(request);
    if (result.kind === 'error') {
      // Unknown or replayed flows do not identify a sign-in to record.
      if (
        result.code !== 'state_invalid' &&
        result.code !== 'state_expired' &&
        result.code !== 'state_used' &&
        result.code !== 'provider_removed'
      ) {
        await this.audit.record({
          action: 'sso.login',
          actor: ANONYMOUS_ACTOR,
          target: { kind: 'user', id: null },
          origin: auditOrigin,
          outcome:
            result.code === 'internal' || result.code === 'provider_unavailable'
              ? 'failure'
              : 'denied',
          metadata: { code: result.code },
          dedupe: repeatableRefusal(auditOrigin, result.code),
        });
      }
      response.redirect(303, `${origin}${ssoLoginErrorUrl(result.code)}`);
      return;
    }
    await this.audit.record({
      action: 'sso.login',
      actor: userActor(result.user),
      target: { kind: 'user', id: result.user.id },
      origin: auditOrigin,
      outcome: 'success',
      metadata: { provider: parsedSlug.data },
    });
    setSessionCookie(response, { user: result.user, ...result.session }, this.config.cookieSecure);
    response.redirect(303, `${origin}${result.redirectPath}`);
  }
}
