import {
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
  StreamableFile,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import {
  ArtifactCatalogQuerySchema,
  ArtifactListQuerySchema,
  ArtifactUploadQuerySchema,
  artifactContentDisposition,
  IdSchema,
  type Me,
} from '@app/protocol';
import type { Request, Response } from 'express';
import { BodylessMutation, CurrentUser, Public, RawMutation } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { selectedOrganization } from '../organizations/organization-access.js';
import { ArtifactsService } from './artifacts.service.js';

/** Runner artifact upload and session-scoped artifact reads and downloads. */
@Controller('api')
export class ArtifactsController {
  constructor(@Inject(ArtifactsService) private readonly artifacts: ArtifactsService) {}

  /**
   * Accepts a raw upload from the sandbox attached to the session.
   * @param id - Session id.
   * @param query - Upload metadata.
   * @param request - Request carrying the runner token and bytes.
   * @param response - Response whose status distinguishes a retry.
   * @returns Stored metadata.
   */
  @Public()
  @RawMutation()
  @Post('runner/sessions/:id/artifacts')
  async upload(
    @Param('id') id: string,
    @Query() query: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    try {
      if (request.get('Content-Type') !== 'application/octet-stream') {
        throw new UnsupportedMediaTypeException('Expected application/octet-stream');
      }
      const result = await this.artifacts.upload(
        parseInput(IdSchema, id),
        parseInput(ArtifactUploadQuerySchema, query),
        request,
      );
      response.status(result.retry ? 200 : 201);
      return result.artifact;
    } finally {
      // A refusal or retry does not need the remaining body. Close instead
      // of keeping a connection available for another request behind it.
      if (!request.complete) response.setHeader('Connection', 'close');
    }
  }

  /**
   * Lists readable artifacts across today's organization and personal sessions.
   * @param user - Authenticated caller.
   * @param query - Catalog filters and paging.
   * @returns A catalog page.
   */
  @Get('artifact-catalog')
  @Header('Cache-Control', 'private, no-store')
  catalog(@CurrentUser() user: Me, @Query() query: unknown) {
    return this.artifacts.catalog(
      user.id,
      selectedOrganization(user),
      parseInput(ArtifactCatalogQuerySchema, query),
    );
  }

  /**
   * Lists the user's artifacts.
   * @param user - Authenticated owner.
   * @param query - Optional filters and paging.
   * @returns A page of artifact metadata.
   */
  @Get('artifacts')
  list(@CurrentUser() user: Me, @Query() query: unknown) {
    return this.artifacts.list(
      user.id,
      parseInput(ArtifactListQuerySchema, query),
      selectedOrganization(user),
    );
  }

  /**
   * Reads artifact metadata.
   * @param user - Authenticated owner.
   * @param id - Artifact id.
   * @returns Artifact metadata.
   */
  @Get('artifacts/:id')
  get(@CurrentUser() user: Me, @Param('id') id: string) {
    return this.artifacts.get(user.id, parseInput(IdSchema, id));
  }

  /**
   * Streams an artifact, forcing attachment handling on the client.
   * @param user - Authenticated owner.
   * @param id - Artifact id.
   * @param response - Response receiving download safety headers.
   * @returns An attachment stream.
   */
  @Get('artifacts/:id/content')
  @Header('Cache-Control', 'private, no-store')
  async content(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<StreamableFile> {
    const { artifact, stream } = await this.artifacts.content(user.id, parseInput(IdSchema, id));
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', 'sandbox');
    return new StreamableFile(stream, {
      type: artifact.mediaType,
      disposition: artifactContentDisposition(artifact.name),
      length: artifact.size,
    });
  }

  /**
   * Deletes an owned artifact and schedules the removal of its bytes.
   * @param user - Authenticated owner.
   * @param id - Artifact id.
   */
  @Delete('artifacts/:id')
  @BodylessMutation()
  @HttpCode(204)
  async delete(@CurrentUser() user: Me, @Param('id') id: string): Promise<void> {
    await this.artifacts.delete(user.id, parseInput(IdSchema, id));
  }
}
