import type { IncomingMessage } from 'node:http';
import {
  Body,
  Controller,
  ForbiddenException,
  HttpCode,
  Inject,
  Post,
  Req,
  Res,
  BadRequestException,
} from '@nestjs/common';
import { type EgressDecision, EgressDecisionRequestSchema } from '@app/protocol';
import type { Response } from 'express';
import { Public } from '../auth/auth.guard.js';
import { EgressCallerRefused, EgressService } from './egress.service.js';

/**
 * The route the egress proxy asks before it opens a connection for a
 * sandbox: `POST /api/egress/decisions` (`EGRESS_DECISION_PATH`).
 *
 * @remarks
 * No login cookie: the caller must present the proxy's credential
 * (`Bearer`, the token the server wrote to `ORCH_EGRESS_TOKEN_FILE` at start)
 * from one of the proxy's addresses (`ORCH_EGRESS_PROXY_URL`'s host); the
 * server refuses anyone else with 403. A sandbox cannot use
 * it to learn more than the proxy tells it anyway. Answers say
 * `Cache-Control: no-store`. See docs/protocol.md, "Network egress".
 */
@Public()
@Controller('api/egress')
export class EgressController {
  constructor(@Inject(EgressService) private readonly egress: EgressService) {}

  /**
   * Decides whether a sandbox may reach a destination.
   *
   * @param body - `EgressDecisionRequest`.
   * @param incoming - The request; its socket peer must be the proxy.
   * @param response - Receives `Cache-Control: no-store`.
   * @returns The decision (200).
   * @throws BadRequestException for a body that is not a request.
   * @throws ForbiddenException when the caller is not the proxy.
   */
  @Post('decisions')
  @HttpCode(200)
  async decide(
    @Body() body: unknown,
    @Req() incoming: IncomingMessage,
    @Res({ passthrough: true }) response: Response,
  ): Promise<EgressDecision> {
    response.setHeader('Cache-Control', 'no-store');
    const request = EgressDecisionRequestSchema.safeParse(body);
    if (!request.success) throw new BadRequestException('Invalid egress decision request');
    try {
      return await this.egress.decide(
        request.data,
        incoming.socket.remoteAddress,
        incoming.headers.authorization,
      );
    } catch (error) {
      if (error instanceof EgressCallerRefused) throw new ForbiddenException(error.message);
      throw error;
    }
  }
}
