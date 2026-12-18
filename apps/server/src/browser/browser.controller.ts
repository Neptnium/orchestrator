import { STATUS_CODES } from 'node:http';
import {
  Body,
  Controller,
  HttpCode,
  HttpException,
  Inject,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import {
  BROWSER_ERROR_HTTP_STATUS,
  BrowserCommandSchema,
  IdSchema,
  isTerminalSessionStatus,
  type BrowserApiError,
  type BrowserError,
  type Me,
} from '@app/protocol';
import type { Request } from 'express';
import { CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { SandboxesService } from '../sandboxes/sandboxes.service.js';
import { RunnerForwarding } from '../instances/runner-forwarding.service.js';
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
    @Inject(SandboxesService) private readonly sandboxes: SandboxesService,
    @Inject(BrowserRelay) private readonly relay: BrowserRelay,
    @Inject(RunnerForwarding) private readonly forwarding: RunnerForwarding,
  ) {}

  /**
   * Gives the session's browser a command: navigate, back, forward or reload.
   *
   * @remarks
   * Answers 204 once the runner did it. What it changed arrives as session
   * events, for every client of the session. Nothing is stored: a command
   * the runner cannot take now is an error, never a queued action. When the
   * runner is connected to another server, the request is forwarded there.
   *
   * @param user - Authenticated user.
   * @param id - Session id.
   * @param body - A `BrowserCommand`.
   * @param request - The request, forwarded as it is when needed.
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
    @Req() request: Request,
  ): Promise<void> {
    const sessionId = parseInput(IdSchema, id);
    const writable = await this.sessions.requireWritable(user, sessionId);
    const session = { id: writable.id, status: writable.status, sandboxId: writable.sandbox_id };
    const command = BrowserCommandSchema.safeParse(body);
    if (!command.success) {
      throw browserError({
        code: 'invalid_request',
        message:
          'Expected navigate (with an http or https url without credentials), back, forward or reload',
      });
    }
    if (!isTerminalSessionStatus(session.status)) {
      const state = await this.sandboxes.touchForAccess(session.sandboxId, session.id, user.id);
      if (
        state === 'idle_stopping' ||
        state === 'sleeping' ||
        state === 'waking' ||
        state === 'starting' ||
        state === 'wake_failed'
      ) {
        throw browserError({ code: 'runner_unavailable', message: 'Sandbox is waking up' });
      }
    }
    const forwarded = isTerminalSessionStatus(session.status)
      ? null
      : await this.forwarding.forward(request, session.sandboxId, command.data);
    if (forwarded !== null) {
      if (forwarded.status === 204) return;
      throw new HttpException(forwarded.body ?? {}, forwarded.status);
    }
    const result = await this.relay.command(session, command.data);
    if (result.status === 'error') throw browserError(result.error);
  }
}
