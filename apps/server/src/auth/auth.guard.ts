import {
  type CanActivate,
  createParamDecorator,
  type ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Me } from '@app/protocol';
import type { Request } from 'express';
import { AuthService, SESSION_COOKIE } from './auth.service.js';

const PUBLIC_KEY = 'orch:public';

/** A request after the guard ran: carries the authenticated user. */
export type AuthedRequest = Request & { user?: Me };

/**
 * Marks a route as reachable without a login session.
 *
 * @returns A route decorator.
 */
export const Public = (): MethodDecorator & ClassDecorator => SetMetadata(PUBLIC_KEY, true);

/** Parameter decorator injecting the authenticated {@link Me}. */
export const CurrentUser = createParamDecorator((_data: unknown, ctx: ExecutionContext): Me => {
  const user = ctx.switchToHttp().getRequest<AuthedRequest>().user;
  if (user === undefined) throw new UnauthorizedException();
  return user;
});

/**
 * Global guard: requires a valid session cookie on every route not marked
 * {@link Public}, and blocks cross-site state-changing requests.
 *
 * @remarks
 * CSRF defence in depth on top of `SameSite=Lax`: unsafe methods are refused
 * when the browser says the request is cross-site (`Sec-Fetch-Site`) or when
 * `Origin` does not match `Host`.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(AuthService) private readonly auth: AuthService,
  ) {}

  /**
   * Decides whether the request may proceed.
   *
   * @param context - Nest execution context.
   * @returns True to proceed.
   * @throws UnauthorizedException without a valid session; ForbiddenException for cross-site writes.
   */
  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    const request = context.switchToHttp().getRequest<AuthedRequest>();
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) assertSameOrigin(request);
    const isPublic = this.reflector.getAllAndOverride<boolean>(PUBLIC_KEY, [
      context.getHandler(),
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

function assertSameOrigin(request: Request): void {
  if (request.headers['sec-fetch-site'] === 'cross-site') {
    throw new ForbiddenException('Cross-site request refused');
  }
  const origin = request.headers.origin;
  if (origin === undefined) return;
  const host = request.headers['x-forwarded-host'] ?? request.headers.host;
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    throw new ForbiddenException('Invalid Origin');
  }
  if (originHost !== host) throw new ForbiddenException('Cross-origin request refused');
}
