import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpException,
  Inject,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  StreamableFile,
  UnauthorizedException,
} from '@nestjs/common';
import { LoginRequestSchema, type Me, ProfileUpdateSchema } from '@app/protocol';
import express, { type Request, type Response } from 'express';
import { ANONYMOUS_ACTOR, type AuditEntry, userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { clientAddress, clientAddressBucket } from '../common/client-address.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { parseInput } from '../common/validation.js';
import {
  type AuthedRequest,
  BodylessMutation,
  CurrentUser,
  Public,
  RawMutation,
} from './auth.guard.js';
import {
  AuthService,
  type LoginResult,
  LoginThrottledException,
  SESSION_COOKIE,
} from './auth.service.js';
import { MAX_AVATAR_BYTES } from './profile-avatar.js';

const readAvatarBody = express.raw({ type: () => true, limit: MAX_AVATAR_BYTES, inflate: false });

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

/** Seconds within which throttled logins from one address bucket are recorded once. */
const THROTTLED_LOGIN_AUDIT_WINDOW_SECONDS = 60;

/**
 * Login, logout and current user. Logins (successful or refused) and
 * logouts are recorded in the audit log.
 */
@Controller('api/auth')
export class AuthController {
  constructor(
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(AuditService) private readonly audit: AuditService,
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
    const origin = this.audit.origin(request);
    const refused = {
      action: 'auth.login',
      actor: ANONYMOUS_ACTOR,
      target: { kind: 'user', id: null },
      outcome: 'denied',
      origin,
    } as const;
    let result;
    try {
      result = await this.auth.login(
        email,
        password,
        clientAddress(request, this.config.trustedProxies),
      );
    } catch (error) {
      if (error instanceof LoginThrottledException) {
        response.setHeader('Retry-After', error.retryAfterSeconds);
        // Anyone can repeat a throttled login, with any email: once a minute
        // per address bucket of the login quota (an IPv6 /64).
        await this.audit.record({
          ...refused,
          metadata: { email: email.toLowerCase(), reason: 'throttled' },
          dedupe: {
            key: clientAddressBucket(clientAddress(request, this.config.trustedProxies)),
            windowSeconds: THROTTLED_LOGIN_AUDIT_WINDOW_SECONDS,
          },
        });
      }
      throw error;
    }
    if (result === null) {
      await this.audit.record({
        ...refused,
        metadata: { email: email.toLowerCase(), reason: 'invalid_credentials' },
      });
      throw new UnauthorizedException('Invalid email or password');
    }
    setSessionCookie(response, result, this.config.cookieSecure);
    await this.audit.record({
      action: 'auth.login',
      actor: userActor(result.user),
      target: { kind: 'user', id: result.user.id },
      outcome: 'success',
      origin,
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
    if (token !== undefined && token !== '') {
      const user = await this.auth.userForToken(token);
      await this.auth.logout(token);
      // An unknown or expired token ended nothing: nothing to record.
      if (user !== null) {
        await this.audit.record({
          action: 'auth.logout',
          actor: userActor(user),
          target: { kind: 'user', id: user.id },
          outcome: 'success',
          origin: this.audit.origin(request),
        });
      }
    }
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

  /**
   * Updates the caller's display name.
   * @param user - Authenticated user.
   * @param body - Display name update.
   * @param request - HTTP request supplying the audit origin.
   * @returns The updated account.
   */
  @Patch('me')
  async updateProfile(
    @CurrentUser() user: Me,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<Me> {
    const { displayName } = parseInput(ProfileUpdateSchema, body);
    const updated = await this.auth.updateProfileName(user.id, displayName);
    await this.audit.record(this.profileAudit(user, request, 'displayName'));
    return updated;
  }

  /**
   * Stores a bounded raw image upload for the caller.
   * @param user - Authenticated user.
   * @param request - Incoming image bytes.
   * @param response - Response passed through to the raw body parser.
   * @returns The updated account with the new avatar URL.
   */
  @RawMutation()
  @Put('me/avatar')
  async uploadAvatar(
    @CurrentUser() user: Me,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<Me> {
    await new Promise<void>((resolve, reject) => {
      readAvatarBody(request, response, (error?: { status?: number }) => {
        if (error === undefined) resolve();
        else {
          const message =
            error.status === 413
              ? 'Avatar must be at most 1 MiB'
              : 'Could not read the avatar bytes';
          reject(new HttpException(message, error.status ?? 400));
        }
      });
    });
    const data = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
    const updated = await this.auth.uploadAvatar(user.id, data);
    await this.audit.record(this.profileAudit(user, request, 'avatar'));
    return updated;
  }

  /**
   * Removes the caller's avatar.
   * @param user - Authenticated user.
   * @param request - HTTP request supplying the audit origin.
   * @returns The updated account.
   */
  @BodylessMutation()
  @Delete('me/avatar')
  async removeAvatar(@CurrentUser() user: Me, @Req() request: Request): Promise<Me> {
    const updated = await this.auth.removeAvatar(user.id);
    await this.audit.record(this.profileAudit(user, request, 'avatar'));
    return updated;
  }

  /**
   * Serves the current avatar after authenticating the caller.
   * @param user - Authenticated user.
   * @param version - Version from the URL returned in Me.
   * @returns Image bytes with their detected content type.
   */
  @Get('me/avatar')
  @Header('Cache-Control', 'private, no-cache')
  @Header('X-Content-Type-Options', 'nosniff')
  async avatar(@CurrentUser() user: Me, @Query('v') version: unknown): Promise<StreamableFile> {
    const { data, type } = await this.auth.readAvatar(user, version);
    return new StreamableFile(data, { type });
  }

  private profileAudit(user: Me, request: Request, field: 'displayName' | 'avatar'): AuditEntry {
    return {
      action: 'auth.profile_update',
      actor: userActor(user),
      target: { kind: 'user', id: user.id },
      outcome: 'success',
      origin: this.audit.origin(request),
      metadata: { field },
    };
  }
}
