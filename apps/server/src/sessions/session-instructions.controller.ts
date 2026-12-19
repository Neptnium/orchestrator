import { Controller, Get, Header, Inject, Param } from '@nestjs/common';
import { IdSchema, type Me, type SessionInstructions } from '@app/protocol';
import { CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { SessionInstructionsService } from './session-instructions.service.js';

/** What a session's agent was told (`GET /api/sessions/:id/instructions`). */
@Controller('api/sessions/:id/instructions')
export class SessionInstructionsController {
  constructor(
    @Inject(SessionInstructionsService) private readonly instructions: SessionInstructionsService,
  ) {}

  /**
   * Reads the session's captured instructions, part by part.
   * @param user - Signed-in caller.
   * @param id - Session.
   * @returns The parts the caller may read.
   */
  @Get()
  @Header('Cache-Control', 'no-store')
  read(@CurrentUser() user: Me, @Param('id') id: string): Promise<SessionInstructions> {
    return this.instructions.read(user, parseInput(IdSchema, id));
  }
}
