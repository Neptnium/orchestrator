import {
  Body,
  Controller,
  Header,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import { IdSchema, isTerminalSessionStatus, TurnAdmissionRequestSchema } from '@app/protocol';
import type { Request } from 'express';
import { Public } from '../auth/auth.guard.js';
import { apiError } from '../common/api-error.js';
import { parseInput } from '../common/validation.js';
import { DATABASE, type Db } from '../db/database.js';
import { assertTurnAllowed } from '../kill-switch/kill-switch-admission.js';
import { projectReferenceMembership } from '../organizations/resource-membership.js';
import { checkRunnerGrant } from '../sandboxes/runner-tokens.js';
import { SandboxesService } from '../sandboxes/sandboxes.service.js';
import { CommandsService } from '../sessions/commands.service.js';
import { openHandoff } from '../sessions/handoff/fence.js';
import { budgetSubject, checkBudget } from './budget-accounting.js';

/** Rechecks admission before a runner starts a prompt already in its durable queue. */
@Public()
@Controller('api/runner/sessions')
export class TurnAdmissionController {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(SandboxesService) private readonly sandboxes: SandboxesService,
    @Inject(CommandsService) private readonly commands: CommandsService,
  ) {}

  /**
   * Authorizes a queued prompt only after the runner's preceding events committed.
   * @param sessionId - Session that owns the prompt.
   * @param request - Runner bearer token and peer address.
   * @param body - Prompt command id and runner's durable seq.
   * @throws HttpException for a stale event watermark, budget refusal or invalid runner.
   */
  @Post(':sessionId/turn-admission')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  async admit(
    @Param('sessionId') sessionId: string,
    @Req() request: Request,
    @Body() body: unknown,
  ): Promise<void> {
    const auth = await this.sandboxes.authorizeRunner(request, 'events');
    if (!auth.ok) throw new UnauthorizedException('Invalid runner credentials');
    if (!IdSchema.safeParse(sessionId).success) throw new NotFoundException('Session not found');
    const { commandId, throughSeq } = parseInput(TurnAdmissionRequestSchema, body);
    await this.db.transaction().execute(async (tx) => {
      if (await checkRunnerGrant(tx, auth.grant, true)) {
        throw new UnauthorizedException('Invalid runner credentials');
      }
      const session = await tx
        .selectFrom('sessions')
        .select(['id', 'status', 'last_seq'])
        .where('id', '=', sessionId)
        .where('sandbox_id', '=', auth.grant.sandboxId)
        .where((eb) =>
          projectReferenceMembership(eb.ref('sessions.owner_id'), eb.ref('sessions.project_id')),
        )
        .forShare()
        .executeTakeFirst();
      if (
        session === undefined ||
        isTerminalSessionStatus(session.status) ||
        session.status === 'stopping' ||
        (await this.commands.findDetach(tx, sessionId))
      ) {
        throw new NotFoundException('Session not available');
      }
      const command = await tx
        .selectFrom('runner_commands')
        .select('id')
        .where('id', '=', commandId)
        .where('session_id', '=', sessionId)
        .where('sandbox_id', '=', auth.grant.sandboxId)
        .where('kind', '=', 'session.prompt')
        .where('error', 'is', null)
        .executeTakeFirst();
      if (command === undefined) throw new NotFoundException('Prompt not found');
      if (await openHandoff(tx, sessionId)) {
        throw apiError(409, 'Prompts are paused during the session handoff', {
          code: 'handoff_pending',
        });
      }
      await assertTurnAllowed(tx, sessionId);
      if (session.last_seq < throughSeq) {
        throw apiError(409, 'The preceding session events are still being saved', {
          code: 'events_pending',
        });
      }
      const subject = await budgetSubject(tx, sessionId);
      if (subject !== undefined) await checkBudget(tx, subject);
    });
  }
}
