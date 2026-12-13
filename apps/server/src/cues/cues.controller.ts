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
  Req,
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
import type { Request } from 'express';
import { userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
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
  constructor(
    @Inject(CuesService) private readonly cues: CuesService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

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
   * @param request - HTTP request for audit attribution.
   * @returns The new cue (201).
   */
  @Post('projects/:id/cues')
  create(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<Cue> {
    const projectId = parseInput(IdSchema, id);
    const input = parseInput(CreateCueRequestSchema, body);
    return this.audit.audited(
      {
        action: 'cue.create',
        actor: userActor(user),
        target: { kind: 'project', id: projectId },
        origin: this.audit.origin(request),
        metadata: { fields: Object.keys(input) },
      },
      () => this.cues.create(user, projectId, input),
      (cue) => ({ target: { kind: 'cue', id: cue.id } }),
    );
  }

  /**
   * Changes a cue.
   *
   * @param user - Authenticated user.
   * @param id - Cue id.
   * @param body - `UpdateCueRequest`, at least one field.
   * @param request - HTTP request for audit attribution.
   * @returns The updated cue.
   */
  @Patch('cues/:id')
  update(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<Cue> {
    const cueId = parseInput(IdSchema, id);
    const input = parseInput(UpdateCueRequestSchema, body);
    return this.audit.audited(
      {
        action: 'cue.update',
        actor: userActor(user),
        target: { kind: 'cue', id: cueId },
        origin: this.audit.origin(request),
        metadata: { fields: Object.keys(input) },
      },
      () => this.cues.update(user, cueId, input),
    );
  }

  /**
   * Deletes a cue.
   *
   * @param user - Authenticated user.
   * @param id - Cue id.
   * @param request - HTTP request for audit attribution.
   */
  @BodylessMutation()
  @Delete('cues/:id')
  @HttpCode(204)
  async remove(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Req() request: Request,
  ): Promise<void> {
    const cueId = parseInput(IdSchema, id);
    await this.audit.audited(
      {
        action: 'cue.delete',
        actor: userActor(user),
        target: { kind: 'cue', id: cueId },
        origin: this.audit.origin(request),
      },
      () => this.cues.remove(user, cueId),
    );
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
