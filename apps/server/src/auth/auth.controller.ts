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
import type { Response } from 'express';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { parseInput } from '../common/validation.js';
import { type AuthedRequest, BodylessMutation, CurrentUser, Public } from './auth.guard.js';
import {
  AuthService,
  LOGIN_WINDOW_SECONDS,
  LoginThrottledException,
  SESSION_COOKIE,
} from './auth.service.js';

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
   * @param response - Express response, to set the cookie.
   * @returns The user.
   * @throws UnauthorizedException for wrong credentials.
   * @throws LoginThrottledException with status 429 and a Retry-After header.
   */
  @Public()
  @Post('login')
  @HttpCode(200)
  async login(@Body() body: unknown, @Res({ passthrough: true }) response: Response): Promise<Me> {
    const { email, password } = parseInput(LoginRequestSchema, body);
    let result;
    try {
      result = await this.auth.login(email, password);
    } catch (error) {
      if (error instanceof LoginThrottledException) {
        response.setHeader('Retry-After', LOGIN_WINDOW_SECONDS);
      }
      throw error;
    }
    if (result === null) throw new UnauthorizedException('Invalid email or password');
    response.cookie(SESSION_COOKIE, result.token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: this.config.cookieSecure,
      path: '/',
      expires: result.expiresAt,
    });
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
