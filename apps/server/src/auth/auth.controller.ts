import { type BlockList, isIP, SocketAddress } from 'node:net';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Post,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import { LoginRequestSchema, type Me } from '@app/protocol';
import type { Request, Response } from 'express';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { parseInput } from '../common/validation.js';
import { type AuthedRequest, BodylessMutation, CurrentUser, Public } from './auth.guard.js';
import {
  AuthService,
  type LoginResult,
  LoginThrottledException,
  SESSION_COOKIE,
} from './auth.service.js';

function loginAddress(request: Request, trustedProxies: BlockList): string {
  const peer = request.socket.remoteAddress;
  const type = peer !== undefined && isIP(peer) === 6 ? 'ipv6' : 'ipv4';
  const forwarded =
    peer !== undefined && trustedProxies.check(peer, type)
      ? request.headers['x-real-ip']
      : undefined;
  const address =
    typeof forwarded === 'string' && !forwarded.includes('%') && isIP(forwarded) !== 0
      ? forwarded
      : (peer ?? 'unknown');
  if (isIP(address) !== 6) return address;
  const canonical = new SocketAddress({ address, family: 'ipv6' }).address;
  const mappedPrefix = '::ffff:';
  return canonical.startsWith(mappedPrefix) ? canonical.slice(mappedPrefix.length) : canonical;
}

/**
 * Sets the HTTP-only session cookie of a new login session.
 *
 * @param response - Express response.
 * @param result - The login session.
 * @param secure - Whether to add the `Secure` attribute (`ORCH_COOKIE_SECURE`).
 */
export function setSessionCookie(response: Response, result: LoginResult, secure: boolean): void {
  response.cookie(SESSION_COOKIE, result.token, {
    httpOnly: true,
    sameSite: 'lax',
    secure,
    path: '/',
    expires: result.expiresAt,
  });
}

/** Login, logout and current user. */
@Controller('api/auth')
export class AuthController {
  constructor(
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * Logs in and sets the HTTP-only session cookie.
   *
   * @param body - `{ email, password }`.
   * @param request - Express request, to resolve the client address.
   * @param response - Express response, to set the cookie.
   * @returns The user.
   * @throws UnauthorizedException for wrong credentials.
   * @throws LoginThrottledException with status 429 and a Retry-After header.
   */
  @Public()
  @Post('login')
  @HttpCode(200)
  async login(
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<Me> {
    const { email, password } = parseInput(LoginRequestSchema, body);
    let result;
    try {
      result = await this.auth.login(
        email,
        password,
        loginAddress(request, this.config.trustedProxies),
      );
    } catch (error) {
      if (error instanceof LoginThrottledException) {
        response.setHeader('Retry-After', error.retryAfterSeconds);
      }
      throw error;
    }
    if (result === null) throw new UnauthorizedException('Invalid email or password');
    setSessionCookie(response, result, this.config.cookieSecure);
    return result.user;
  }

  /**
   * Ends the login session and clears the cookie.
   *
   * @param request - Express request, to read the cookie.
   * @param response - Express response, to clear the cookie.
   */
  @Public()
  @BodylessMutation()
  @Post('logout')
  @HttpCode(204)
  async logout(
    @Req() request: AuthedRequest,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    const token = (request.cookies as Record<string, string> | undefined)?.[SESSION_COOKIE];
    if (token !== undefined) await this.auth.logout(token);
    response.clearCookie(SESSION_COOKIE, { path: '/' });
  }

  /**
   * Returns the authenticated user.
   *
   * @param user - Injected by the guard.
   * @returns The user.
   */
  @Get('me')
  me(@CurrentUser() user: Me): Me {
    return user;
  }
}
