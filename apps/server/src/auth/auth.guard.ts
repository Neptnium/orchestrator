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
import type { Me } from '@app/protocol';
import type { Request } from 'express';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { AuthService, SESSION_COOKIE } from './auth.service.js';

const PUBLIC_KEY = 'orch:public';
const BODYLESS_MUTATION_KEY = 'orch:bodyless-mutation';
const RAW_MUTATION_KEY = 'orch:raw-mutation';

/** A request after the guard ran: carries the authenticated user. */
export type AuthedRequest = Request & { user?: Me };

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
 * Requires a session cookie on protected routes and checks the origin and media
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
    const token = (request.cookies as Record<string, string> | undefined)?.[SESSION_COOKIE];
    if (token === undefined || token === '') throw new UnauthorizedException();
    const user = await this.auth.userForToken(token);
    if (user === null) throw new UnauthorizedException();
    request.user = user;
    return true;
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
