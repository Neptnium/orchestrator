import {
  type CanActivate,
  createParamDecorator,
  type ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  SetMetadata,
  UnauthorizedException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  IdSchema,
  type Me,
  personalTokenRouteScope,
  ROUTE_ACCESS,
  UpdateProjectRequestSchema,
} from '@app/protocol';
import type { Request, Response } from 'express';
import { auditFailureOf, userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { projectChanges } from '../audit/project-changes.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { OrganizationAccess } from '../organizations/organization-access.js';
import { PersonalTokensService } from '../public-api/personal-tokens.service.js';
import { AuthService, LoginThrottledException, SESSION_COOKIE } from './auth.service.js';

const routes = new Map(ROUTE_ACCESS.map((rule) => [`${rule.method} ${rule.path}`, rule]));

const PUBLIC_KEY = 'orch:public';
const BODYLESS_MUTATION_KEY = 'orch:bodyless-mutation';
const RAW_MUTATION_KEY = 'orch:raw-mutation';

/** A request after the guard ran: carries the authenticated user. */
export type AuthedRequest = Request & {
  user?: Me;
  bearerStillValid?: () => Promise<boolean>;
};

/**
 * Marks a route as reachable without a login session.
 *
 * @returns A route decorator.
 */
export const Public = (): MethodDecorator & ClassDecorator => SetMetadata(PUBLIC_KEY, true);

/**
 * Allows a mutating route to be called with an empty body and no JSON content type.
 *
 * @returns A route decorator.
 */
export const BodylessMutation = (): MethodDecorator => SetMetadata(BODYLESS_MUTATION_KEY, true);

/**
 * Allows a route to validate and consume its own raw request body.
 * @returns A route decorator.
 */
export const RawMutation = (): MethodDecorator => SetMetadata(RAW_MUTATION_KEY, true);

/** Parameter decorator injecting the authenticated {@link Me}. */
export const CurrentUser = createParamDecorator((_data: unknown, ctx: ExecutionContext): Me => {
  const user = ctx.switchToHttp().getRequest<AuthedRequest>().user;
  if (user === undefined) throw new UnauthorizedException();
  return user;
});

/**
 * Authenticates protected routes with a cookie or permitted Bearer token and checks the origin and media
 * type on every state-changing request, including {@link Public} routes.
 *
 * @remarks
 * Compares a supplied origin against the configured browser-facing origin or
 * the direct request's scheme, host and port. Cross-site fetch metadata is
 * refused even without an origin.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(PersonalTokensService) private readonly tokens: PersonalTokensService,
    @Inject(OrganizationAccess) private readonly organizations: OrganizationAccess,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Decides whether the request may proceed.
   *
   * @param context - Nest execution context.
   * @returns True to proceed.
   * @throws UnauthorizedException without a valid session.
   * @throws ForbiddenException for cross-origin writes.
   * @throws UnsupportedMediaTypeException for mutations that require JSON.
   */
  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    const request = context.switchToHttp().getRequest<AuthedRequest>();
    const handler = context.getHandler();
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
      assertSameOrigin(request, this.config.publicOrigin);
      const bodyless =
        this.reflector.get<boolean | undefined>(BODYLESS_MUTATION_KEY, handler) ?? false;
      if (!this.reflector.get<boolean>(RAW_MUTATION_KEY, handler)) {
        assertJson(request, bodyless);
      }
    }
    const isPublic = this.reflector.getAllAndOverride<boolean>(PUBLIC_KEY, [
      handler,
      context.getClass(),
    ]);
    if (isPublic) return true;
    if (request.headers.authorization !== undefined) {
      const match = /^Bearer ([^\s]+)$/i.exec(request.headers.authorization);
      const path = (request.route as { path?: unknown } | undefined)?.path;
      const scope =
        typeof path === 'string' ? personalTokenRouteScope(request.method, path) : undefined;
      if (match?.[1] === undefined || scope === undefined) throw new UnauthorizedException();
      const response = context.switchToHttp().getResponse<Response>();
      response.setHeader('Cache-Control', 'no-store');
      try {
        const { user: account, tokenId } = await this.tokens.authenticate(
          match[1],
          scope,
          request.socket.remoteAddress ?? 'unknown',
        );
        const user = { ...account, admin: false };
        await this.authorizeRoute(request, user);
        request.user = user;
        request.bearerStillValid = () => this.tokens.isActive(tokenId, user.id, scope);
      } catch (error) {
        if (error instanceof LoginThrottledException) {
          response.setHeader('Retry-After', error.retryAfterSeconds);
        }
        throw error;
      }
      return true;
    }
    const token = (request.cookies as Record<string, string> | undefined)?.[SESSION_COOKIE];
    if (token === undefined || token === '') throw new UnauthorizedException();
    const user = await this.auth.userForToken(token);
    if (user === null) throw new UnauthorizedException();
    await this.authorizeRoute(request, user);
    request.user = user;
    return true;
  }

  private async authorizeRoute(request: Request, user: Me): Promise<void> {
    const route = request.route as { path: string };
    const method = request.method === 'HEAD' ? 'GET' : request.method;
    const rule = routes.get(`${method} ${route.path}`);
    if (rule === undefined) throw new Error(`Missing access rule for ${method} ${route.path}`);
    if (
      !user.admin &&
      method === 'DELETE' &&
      route.path === '/api/source-control/connections/:id'
    ) {
      const id = IdSchema.safeParse(request.params['id']);
      await this.audit.record({
        action: 'source_control.connection_remove',
        actor: userActor(user),
        target: {
          kind: 'source_control_connection',
          id: id.success ? id.data : null,
        },
        outcome: 'denied',
        origin: this.audit.origin(request),
        metadata: { status: 403, code: 'admin_required' },
      });
    }
    try {
      await this.organizations.checkRoute(rule, request, user);
    } catch (error) {
      if (method === 'PATCH' && route.path === '/api/projects/:id') {
        const id = IdSchema.safeParse(request.params['id']);
        const update = UpdateProjectRequestSchema.safeParse(request.body);
        if (id.success && update.success) {
          const failure = auditFailureOf(error);
          for (const change of projectChanges(update.data, null)) {
            await this.audit.record({
              action: change.action,
              actor: userActor(user),
              target: { kind: 'project', id: id.data },
              outcome: failure.outcome,
              origin: this.audit.origin(request),
              metadata: { ...change.metadata, ...failure.metadata },
            });
          }
        }
      }
      throw error;
    }
  }
}

function assertSameOrigin(request: Request, publicOrigin: string | null): void {
  if (request.headers['sec-fetch-site'] === 'cross-site') {
    throw new ForbiddenException('Cross-site request refused');
  }
  const origin = request.headers.origin;
  if (origin === undefined) return;
  if (origin !== (publicOrigin ?? directOrigin(request))) {
    throw new ForbiddenException('Cross-origin request refused');
  }
}

/**
 * Returns the browser-facing origin of a request: the configured public
 * origin, else the origin the request itself was made to.
 *
 * @remarks
 * What the server puts in the URLs it gives a provider (a GitHub App's
 * pages, a GitLab redirect URI). The request policy has already checked a
 * write's `Origin` against the same value.
 *
 * @param request - The request.
 * @param publicOrigin - `ORCH_PUBLIC_ORIGIN`, or null.
 * @returns The origin, or null when the request's host header is unusable.
 */
export function browserOrigin(request: Request, publicOrigin: string | null): string | null {
  return publicOrigin ?? directOrigin(request) ?? null;
}

function directOrigin(request: Request): string | undefined {
  const host = request.headers.host;
  if (host === undefined || /[/\\?#@,\s]/.test(host)) return undefined;
  // Express derives protocol from the socket with its default proxy trust disabled.
  return URL.parse(`${request.protocol}://${host}`)?.origin;
}

function assertJson(request: Request, bodyless: boolean): void {
  const hasBody =
    request.headers['transfer-encoding'] !== undefined ||
    Number(request.headers['content-length'] ?? 0) > 0;
  if (bodyless && !hasBody) return;
  if (request.is('application/json') !== 'application/json') {
    throw new UnsupportedMediaTypeException('Expected Content-Type: application/json');
  }
}
