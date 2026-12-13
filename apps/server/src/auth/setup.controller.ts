import { Body, Controller, Get, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
import type { Me } from '@app/protocol';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { ANONYMOUS_ACTOR, auditFailureOf, userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { clientAddress, clientAddressBucket } from '../common/client-address.js';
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

/** Seconds within which refused setups from one address bucket with one status are recorded once. */
const REFUSED_SETUP_AUDIT_WINDOW_SECONDS = 60;

/**
 * First-run setup: whether it is needed, and creating the first admin. Each
 * setup, and each refused one (once a minute per address bucket and status: the
 * route is public), is recorded in the audit log.
 */
@Controller('api/setup')
export class SetupController {
  constructor(
    @Inject(SetupService) private readonly setup: SetupService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(AuditService) private readonly audit: AuditService,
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
   * @param request - Express request, for the audit log.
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
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<Me> {
    const input = parseInput(SetupRequestSchema, body);
    const origin = this.audit.origin(request);
    let result;
    try {
      result = await this.setup.complete(input);
    } catch (error) {
      if (error instanceof LoginThrottledException) {
        response.setHeader('Retry-After', error.retryAfterSeconds);
      }
      const failure = auditFailureOf(error);
      await this.audit.record({
        action: 'auth.setup',
        actor: ANONYMOUS_ACTOR,
        target: { kind: 'instance', id: null },
        outcome: failure.outcome,
        origin,
        metadata: { email: input.email.toLowerCase(), ...failure.metadata },
        dedupe: {
          key: JSON.stringify([
            clientAddressBucket(clientAddress(request, this.config.trustedProxies)),
            failure.metadata.status,
          ]),
          windowSeconds: REFUSED_SETUP_AUDIT_WINDOW_SECONDS,
        },
      });
      throw error;
    }
    setSessionCookie(response, result, this.config.cookieSecure);
    await this.audit.record({
      action: 'auth.setup',
      actor: userActor(result.user),
      target: { kind: 'instance', id: null },
      outcome: 'success',
      origin,
      metadata: { adminId: result.user.id, email: result.user.email },
    });
    return result.user;
  }
}
