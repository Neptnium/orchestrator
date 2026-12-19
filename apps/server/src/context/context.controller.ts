import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpException,
  Inject,
  Param,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import {
  ContextDocumentInputSchema,
  ContextDocumentUpdateSchema,
  ContextRestoreSchema,
  ContextToolRequestSchema,
  IdSchema,
  RUNNER_AUTH_HTTP_STATUS,
  type ContextDocument,
  type ContextDocumentList,
  type ContextToolResult,
  type ContextVersion,
  type ContextVersionList,
  type Me,
} from '@app/protocol';
import type { Request } from 'express';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { BodylessMutation, CurrentUser, Public } from '../auth/auth.guard.js';
import { parseInput } from '../common/validation.js';
import { SandboxesService } from '../sandboxes/sandboxes.service.js';
import { ContextService } from './context.service.js';

/** A version number in a path. */
const VersionParamSchema = z.coerce.number().int().positive().max(2_147_483_647);

/** An organization's context documents, for people. */
@Controller('api/organizations/:id/context')
export class ContextController {
  constructor(
    @Inject(ContextService) private readonly context: ContextService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Lists the documents.
   * @param user - Signed-in caller.
   * @param id - Organization.
   * @returns The documents the caller may see.
   */
  @Get()
  @Header('Cache-Control', 'no-store')
  list(@CurrentUser() user: Me, @Param('id') id: string): Promise<ContextDocumentList> {
    return this.context.list(user, parseInput(IdSchema, id));
  }

  /**
   * Creates a document.
   * @param user - Signed-in caller.
   * @param request - HTTP request, for the audit origin.
   * @param id - Organization.
   * @param body - Document.
   * @returns The document.
   */
  @Post()
  create(
    @CurrentUser() user: Me,
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<ContextDocument> {
    return this.context.create(
      user,
      parseInput(IdSchema, id),
      parseInput(ContextDocumentInputSchema, body),
      this.audit.origin(request),
    );
  }

  /**
   * Reads a document.
   * @param user - Signed-in caller.
   * @param id - Organization.
   * @param documentId - Document.
   * @returns The document with its body.
   */
  @Get(':documentId')
  @Header('Cache-Control', 'no-store')
  get(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('documentId') documentId: string,
  ): Promise<ContextDocument> {
    return this.context.get(user, parseInput(IdSchema, id), parseInput(IdSchema, documentId));
  }

  /**
   * Replaces a document, as a new version.
   * @param user - Signed-in caller.
   * @param request - HTTP request, for the audit origin.
   * @param id - Organization.
   * @param documentId - Document.
   * @param body - The document and the version it was edited from.
   * @returns The document.
   */
  @Put(':documentId')
  update(
    @CurrentUser() user: Me,
    @Req() request: Request,
    @Param('id') id: string,
    @Param('documentId') documentId: string,
    @Body() body: unknown,
  ): Promise<ContextDocument> {
    return this.context.update(
      user,
      parseInput(IdSchema, id),
      parseInput(IdSchema, documentId),
      parseInput(ContextDocumentUpdateSchema, body),
      this.audit.origin(request),
    );
  }

  /**
   * Deletes a document and its history.
   * @param user - Signed-in caller.
   * @param request - HTTP request, for the audit origin.
   * @param id - Organization.
   * @param documentId - Document.
   */
  @Delete(':documentId')
  @BodylessMutation()
  @HttpCode(204)
  async remove(
    @CurrentUser() user: Me,
    @Req() request: Request,
    @Param('id') id: string,
    @Param('documentId') documentId: string,
  ): Promise<void> {
    await this.context.remove(
      user,
      parseInput(IdSchema, id),
      parseInput(IdSchema, documentId),
      this.audit.origin(request),
    );
  }

  /**
   * A document's history.
   * @param user - Signed-in caller.
   * @param id - Organization.
   * @param documentId - Document.
   * @returns The versions kept, newest first.
   */
  @Get(':documentId/versions')
  @Header('Cache-Control', 'no-store')
  versions(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('documentId') documentId: string,
  ): Promise<ContextVersionList> {
    return this.context.versions(user, parseInput(IdSchema, id), parseInput(IdSchema, documentId));
  }

  /**
   * One version with its content.
   * @param user - Signed-in caller.
   * @param id - Organization.
   * @param documentId - Document.
   * @param version - Version number.
   * @returns The version.
   */
  @Get(':documentId/versions/:version')
  @Header('Cache-Control', 'no-store')
  version(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('documentId') documentId: string,
    @Param('version') version: string,
  ): Promise<ContextVersion> {
    return this.context.version(
      user,
      parseInput(IdSchema, id),
      parseInput(IdSchema, documentId),
      parseInput(VersionParamSchema, version),
    );
  }

  /**
   * Restores a version as a new one.
   * @param user - Signed-in caller.
   * @param request - HTTP request, for the audit origin.
   * @param id - Organization.
   * @param documentId - Document.
   * @param body - The version to restore and the current one.
   * @returns The document.
   */
  @Post(':documentId/restore')
  @HttpCode(200)
  restore(
    @CurrentUser() user: Me,
    @Req() request: Request,
    @Param('id') id: string,
    @Param('documentId') documentId: string,
    @Body() body: unknown,
  ): Promise<ContextDocument> {
    return this.context.restore(
      user,
      parseInput(IdSchema, id),
      parseInput(IdSchema, documentId),
      parseInput(ContextRestoreSchema, body),
      this.audit.origin(request),
    );
  }
}

/** The runner-token route of the agent command (`orch-context`). */
@Public()
@Controller('api/runner/sessions/:sessionId/context')
export class RunnerContextController {
  constructor(
    @Inject(SandboxesService) private readonly sandboxes: SandboxesService,
    @Inject(ContextService) private readonly context: ContextService,
  ) {}

  /**
   * Lists, reads or searches the documents in the session's project scope.
   * @param request - HTTP request with the runner's bearer token.
   * @param sessionId - Session attached to the runner's sandbox.
   * @param body - The command's request.
   * @returns The answer.
   */
  @Post()
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  async request(
    @Req() request: Request,
    @Param('sessionId') sessionId: string,
    @Body() body: unknown,
  ): Promise<ContextToolResult> {
    const auth = await this.sandboxes.authorizeRunner(request, 'events');
    if (!auth.ok) {
      throw new HttpException('Invalid runner credentials', RUNNER_AUTH_HTTP_STATUS[auth.code]);
    }
    return this.context.runnerRequest(
      auth.grant,
      parseInput(IdSchema, sessionId),
      parseInput(ContextToolRequestSchema, body),
    );
  }
}
