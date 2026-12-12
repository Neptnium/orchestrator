import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import {
  type CommandAccepted,
  CreateCueRequestSchema,
  type Cue,
  type CueRunAccepted,
  IdSchema,
  type Me,
  UpdateCueRequestSchema,
} from '@app/protocol';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { CuesService } from './cues.service.js';

/**
 * The Cues tab's routes, running a cue from the composer, and stopping a
 * command cue (docs/protocol.md, "Cues"). Every route requires a login
 * session; another user's project, cue or session is "not found".
 */
@Controller('api')
export class CuesController {
  constructor(@Inject(CuesService) private readonly cues: CuesService) {}

  /**
   * Lists a project's cues.
   *
   * @param user - Authenticated user.
   * @param id - Project id.
   * @returns `Cue[]`, oldest first.
   */
  @Get('projects/:id/cues')
  list(@CurrentUser() user: Me, @Param('id') id: string): Promise<Cue[]> {
    return this.cues.list(user, parseInput(IdSchema, id));
  }

  /**
   * Creates a cue.
   *
   * @param user - Authenticated user.
   * @param id - Project id.
   * @param body - `CreateCueRequest`.
   * @returns The new cue (201).
   */
  @Post('projects/:id/cues')
  create(@CurrentUser() user: Me, @Param('id') id: string, @Body() body: unknown): Promise<Cue> {
    return this.cues.create(
      user,
      parseInput(IdSchema, id),
      parseInput(CreateCueRequestSchema, body),
    );
  }

  /**
   * Changes a cue.
   *
   * @param user - Authenticated user.
   * @param id - Cue id.
   * @param body - `UpdateCueRequest`, at least one field.
   * @returns The updated cue.
   */
  @Patch('cues/:id')
  update(@CurrentUser() user: Me, @Param('id') id: string, @Body() body: unknown): Promise<Cue> {
    return this.cues.update(
      user,
      parseInput(IdSchema, id),
      parseInput(UpdateCueRequestSchema, body),
    );
  }

  /**
   * Deletes a cue.
   *
   * @param user - Authenticated user.
   * @param id - Cue id.
   */
  @BodylessMutation()
  @Delete('cues/:id')
  @HttpCode(204)
  async remove(@CurrentUser() user: Me, @Param('id') id: string): Promise<void> {
    await this.cues.remove(user, parseInput(IdSchema, id));
  }

  /**
   * Runs a cue of the session's project in the session.
   *
   * @param user - Authenticated user.
   * @param id - Session id.
   * @param cueId - Cue id.
   * @returns The command the cue became (202).
   */
  @BodylessMutation()
  @Post('sessions/:id/cues/:cueId/run')
  @HttpCode(202)
  run(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('cueId') cueId: string,
  ): Promise<CueRunAccepted> {
    return this.cues.run(user, parseInput(IdSchema, id), parseInput(IdSchema, cueId));
  }

  /**
   * Stops a command cue that runs.
   *
   * @param user - Authenticated user.
   * @param id - Session id.
   * @param commandId - The `session.run_script` command of the run.
   * @returns The `session.stop_script` command id (202).
   */
  @BodylessMutation()
  @Post('sessions/:id/scripts/:commandId/stop')
  @HttpCode(202)
  stop(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('commandId') commandId: string,
  ): Promise<CommandAccepted> {
    return this.cues.stopScript(user, parseInput(IdSchema, id), parseInput(IdSchema, commandId));
  }
}
