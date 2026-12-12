import { STATUS_CODES } from 'node:http';
import { Body, Controller, HttpCode, HttpException, Inject, Param, Post } from '@nestjs/common';
import {
  BROWSER_ERROR_HTTP_STATUS,
  BrowserCommandSchema,
  IdSchema,
  type BrowserApiError,
  type BrowserError,
  type Me,
} from '@app/protocol';
import { CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { BrowserRelay } from './browser-relay.service.js';

/**
 * Builds the HTTP error of a browser error: the usual error body plus the
 * protocol's code, with the status the protocol gives that code.
 *
 * @param error - The browser error.
 * @returns The exception to throw.
 */
function browserError({ code, message }: BrowserError): HttpException {
  const statusCode = BROWSER_ERROR_HTTP_STATUS[code];
  const body: BrowserApiError = {
    statusCode,
    error: STATUS_CODES[statusCode] ?? 'Browser error',
    message,
    code,
  };
  return new HttpException(body, statusCode);
}

/**
 * Commands of the Browser panel, for the owner of the session. The viewer
 * stream is a WebSocket on `…/browser/stream`, accepted by `BrowserRelay`.
 */
@Controller('api/sessions/:id/browser')
export class BrowserController {
  constructor(
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(BrowserRelay) private readonly relay: BrowserRelay,
  ) {}

  /**
   * Gives the session's browser a command: navigate, back, forward or reload.
   *
   * @remarks
   * Answers 204 once the runner did it. What it changed arrives as session
   * events, for every client of the session. Nothing is stored: a command
   * the runner cannot take now is an error, never a queued action.
   *
   * @param user - Authenticated user.
   * @param id - Session id.
   * @param body - A `BrowserCommand`.
   * @throws NotFoundException when the session is absent or owned by someone else.
   * @throws HttpException with a `BrowserApiError` body for an invalid
   *   command (400) and for every browser error.
   */
  @Post('commands')
  @HttpCode(204)
  async command(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<void> {
    const session = await this.sessions.get(user, parseInput(IdSchema, id));
    const command = BrowserCommandSchema.safeParse(body);
    if (!command.success) {
      throw browserError({
        code: 'invalid_request',
        message:
          'Expected navigate (with an http or https url without credentials), back, forward or reload',
      });
    }
    const result = await this.relay.command(session, command.data);
    if (result.status === 'error') throw browserError(result.error);
  }
}
