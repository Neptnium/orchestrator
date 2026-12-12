import { Body, Controller, Get, HttpCode, Inject, Post, Res } from '@nestjs/common';
import type { Me } from '@app/protocol';
import type { Response } from 'express';
import { z } from 'zod';
import { parseInput } from '../common/validation.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { setSessionCookie } from './auth.controller.js';
import { Public } from './auth.guard.js';
import { LoginThrottledException } from './auth.service.js';
import { SetupService } from './setup.service.js';

/**
 * Body of `POST /api/setup`.
 *
 * @remarks
 * Kept here rather than in `@app/protocol`: the web app sends it as a plain
 * object and reads back the protocol's `Me`. The password rules are checked
 * by `SetupService` (the same as for a reset); the length cap only bounds
 * the work of hashing, as for login.
 */
export const SetupRequestSchema = z.object({
  token: z.string().trim().min(1).max(256),
  email: z.email().max(320),
  password: z.string().max(1024),
});

/** Answer of `GET /api/setup`. */
export interface SetupStatus {
  /** True while no account exists: the web app shows the setup page instead of login. */
  needed: boolean;
}

/** First-run setup: whether it is needed, and creating the first admin. */
@Controller('api/setup')
export class SetupController {
  constructor(
    @Inject(SetupService) private readonly setup: SetupService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * Tells whether the first-run setup is needed, and nothing else.
   *
   * @returns `{ needed }`.
   */
  @Public()
  @Get()
  async status(): Promise<SetupStatus> {
    return { needed: await this.setup.isNeeded() };
  }

  /**
   * Creates the first admin with the one-time setup token and logs it in
   * (sets the session cookie, like login).
   *
   * @param body - `{ token, email, password }`.
   * @param response - Express response, to set the cookie.
   * @returns The new admin.
   * @throws BadRequestException for an invalid body or a password that breaks the rules.
   * @throws ForbiddenException for a wrong, consumed or expired token.
   * @throws SetupUnavailableException (409) once an account exists.
   * @throws LoginThrottledException with status 429 and a Retry-After header.
   */
  @Public()
  @Post()
  @HttpCode(200)
  async complete(
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<Me> {
    const input = parseInput(SetupRequestSchema, body);
    let result;
    try {
      result = await this.setup.complete(input);
    } catch (error) {
      if (error instanceof LoginThrottledException) {
        response.setHeader('Retry-After', error.retryAfterSeconds);
      }
      throw error;
    }
    setSessionCookie(response, result, this.config.cookieSecure);
    return result.user;
  }
}
