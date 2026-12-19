import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import {
  CreateArtifactThreadSchema,
  IdSchema,
  SendArtifactThreadSchema,
  UpdateArtifactThreadSchema,
  type Me,
} from '@app/protocol';
import { CurrentUser } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { ArtifactCommentsService } from './artifact-comments.service.js';

/** Versioned artifact feedback and delivery to the source session. */
@Controller('api/artifacts/:id/comments')
export class ArtifactCommentsController {
  constructor(
    @Inject(ArtifactCommentsService) private readonly comments: ArtifactCommentsService,
  ) {}

  /**
   * Lists an artifact's threads and panel permissions.
   * @param actor - Caller.
   * @param id - Artifact id.
   * @returns The feedback panel state.
   */
  @Get()
  @Header('Cache-Control', 'private, no-store')
  list(@CurrentUser() actor: Me, @Param('id') id: string) {
    return this.comments.list(actor, parseInput(IdSchema, id));
  }

  /**
   * Creates a thread and its first comment.
   * @param actor - Caller.
   * @param id - Artifact id.
   * @param body - Anchor and comment.
   * @returns A promise that resolves when the thread is stored.
   */
  @Post()
  @HttpCode(204)
  create(@CurrentUser() actor: Me, @Param('id') id: string, @Body() body: unknown) {
    return this.comments.create(
      actor,
      parseInput(IdSchema, id),
      parseInput(CreateArtifactThreadSchema, body),
    );
  }

  /**
   * Changes a thread or one of its comments.
   * @param actor - Caller.
   * @param id - Artifact id.
   * @param threadId - Thread id.
   * @param body - Operation and its arguments.
   * @returns A promise that resolves when the update is stored.
   */
  @Patch(':threadId')
  @HttpCode(204)
  update(
    @CurrentUser() actor: Me,
    @Param('id') id: string,
    @Param('threadId') threadId: string,
    @Body() body: unknown,
  ) {
    return this.comments.update(
      actor,
      parseInput(IdSchema, id),
      parseInput(IdSchema, threadId),
      parseInput(UpdateArtifactThreadSchema, body),
    );
  }

  /**
   * Queues feedback for the agent as an ordinary session prompt.
   * @param actor - Caller.
   * @param id - Artifact id.
   * @param threadId - Thread id.
   * @param body - Optional note.
   * @returns The prompt acknowledgement.
   */
  @Post(':threadId/send')
  @HttpCode(202)
  send(
    @CurrentUser() actor: Me,
    @Param('id') id: string,
    @Param('threadId') threadId: string,
    @Body() body: unknown,
  ) {
    const { note } = parseInput(SendArtifactThreadSchema, body);
    return this.comments.send(
      actor,
      parseInput(IdSchema, id),
      parseInput(IdSchema, threadId),
      note,
    );
  }
}
