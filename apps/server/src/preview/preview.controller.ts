import {
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Post,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import {
  PreviewGrantInputSchema,
  type Me,
  type PreviewGrant,
  type PreviewPorts,
} from '@app/protocol';
import type { Request, Response } from 'express';
import { browserOrigin, CurrentUser } from '../auth/auth.guard.js';
import { SESSION_COOKIE } from '../auth/auth.service.js';
import { userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { parseInput } from '../common/validation.js';
import { resourceId } from '../organizations/organization-access.js';
import { PreviewGrants } from './preview-grants.service.js';

/** Port discovery and authenticated grant issuance on the main application origin. */
@Controller('api/sessions/:id/preview')
export class PreviewController {
  constructor(
    @Inject(PreviewGrants) private readonly grants: PreviewGrants,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Lists the available preview ports in a readable session.
   * @param user - Authenticated caller.
   * @param id - Session id checked by the organization guard.
   * @param response - Used to prevent stale cached snapshots.
   * @returns Current port list.
   */
  @Get('ports')
  ports(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<PreviewPorts> {
    response.setHeader('Cache-Control', 'no-store');
    return this.grants.ports(resourceId(id), user.id);
  }

  /** Issues a short-lived navigation grant for a reported port.
   * @param user - Authenticated user with permission to open a session preview.
   * @param id - Session id.
   * @param body - Requested port.
   * @param request - Carries the browser origin and login cookie.
   * @param response - Used to prevent caching the private grant.
   * @returns A new grant URL.
   * @throws UnauthorizedException when the login cookie or app origin is unavailable.
   */
  @Post('grants')
  issue(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<PreviewGrant> {
    response.setHeader('Cache-Control', 'no-store');
    const loginToken = (request.cookies as Record<string, unknown> | undefined)?.[SESSION_COOKIE];
    const origin = browserOrigin(request, this.config.publicOrigin);
    if (typeof loginToken !== 'string' || origin === null) throw new UnauthorizedException();
    const { port } = parseInput(PreviewGrantInputSchema, body);
    const sessionId = resourceId(id);
    return this.audit.audited(
      {
        action: 'preview.grant_issue',
        actor: userActor(user),
        target: { kind: 'session', id: sessionId },
        origin: this.audit.origin(request),
        metadata: { port },
      },
      () => this.grants.issue(loginToken, user.id, sessionId, port, origin),
    );
  }
}
