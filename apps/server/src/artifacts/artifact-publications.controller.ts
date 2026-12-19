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
  Patch,
  Post,
  Req,
  Res,
  StreamableFile,
} from '@nestjs/common';
import {
  artifactContentDisposition,
  CreateArtifactPublicationSchema,
  IdSchema,
  UpdateArtifactPublicationSchema,
  type ArtifactPublication,
  type Me,
} from '@app/protocol';
import type { Request, Response } from 'express';
import { type AuditEntry, userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { BodylessMutation, CurrentUser, Public } from '../auth/auth.guard.js';
import { AuthService, LoginThrottledException, SESSION_COOKIE } from '../auth/auth.service.js';
import { clientAddress } from '../common/client-address.js';
import { parseInput } from '../common/validation.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db } from '../db/database.js';
import { OrganizationAccess } from '../organizations/organization-access.js';
import { ArtifactPublicationsService } from './artifact-publications.service.js';

function publicationAudit(
  action: 'artifact.published' | 'artifact.publication_updated' | 'artifact.publication_revoked',
  user: Me,
  publication: ArtifactPublication,
  rotated = false,
): AuditEntry {
  return {
    actor: userActor(user),
    action,
    outcome: 'success',
    target: { kind: 'session', id: publication.sessionId },
    metadata: {
      publicationId: publication.id,
      artifactId: publication.artifactId,
      version: publication.version,
      audience: publication.audience,
      expiresAt: publication.expiresAt,
      ...(rotated ? { rotated: true } : {}),
    },
  };
}

/** Session publication management and bearer-only snapshot delivery. */
@Controller('api')
export class ArtifactPublicationsController {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(ArtifactPublicationsService) private readonly publications: ArtifactPublicationsService,
    @Inject(OrganizationAccess) private readonly access: OrganizationAccess,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Lists the session's publications for an admitted artifact reader.
   * @param user - Authenticated account.
   * @param id - Producing session id.
   * @returns Management rows and permissions.
   */
  @Get('sessions/:id/artifact-publications')
  @Header('Cache-Control', 'private, no-store')
  list(@CurrentUser() user: Me, @Param('id') id: string) {
    return this.publications.list(user, parseInput(IdSchema, id));
  }

  /**
   * Creates and audits a publication in one transaction.
   * @param user - Authenticated publisher.
   * @param id - Producing session id.
   * @param body - Artifact, audience and expiry.
   * @returns Metadata and the bearer shown once.
   */
  @Post('sessions/:id/artifact-publications')
  @Header('Cache-Control', 'no-store')
  async create(@CurrentUser() user: Me, @Param('id') id: string, @Body() body: unknown) {
    const sessionId = parseInput(IdSchema, id);
    const input = parseInput(CreateArtifactPublicationSchema, body);
    await this.access.checkSession(user, sessionId, 'session.artifacts.download');
    return this.db.transaction().execute(async (tx) => {
      const result = await this.publications.create(tx, user, sessionId, input);
      await this.audit.recordIn(
        tx,
        publicationAudit('artifact.published', user, result.publication),
      );
      return result;
    });
  }

  /**
   * Updates settings or publishes a newer snapshot through the same link.
   *
   * @remarks
   * A change that widens the audience, extends the expiry or replaces the
   * snapshot re-checks the publisher's current artifact download access:
   * keeping publication rights is not enough. Narrowing stays available.
   * The check runs before the transaction opens, and its refusal applies
   * once the locked row shows a widening change: a query on a second pooled
   * connection while the publication lock is held could exhaust the pool.
   *
   * @param user - Authenticated publisher.
   * @param id - Producing session id.
   * @param publicationId - Publication id.
   * @param body - Requested changes.
   * @returns Updated management metadata.
   */
  @Patch('sessions/:id/artifact-publications/:publicationId')
  @Header('Cache-Control', 'private, no-store')
  async update(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('publicationId') publicationId: string,
    @Body() body: unknown,
  ) {
    const sessionId = parseInput(IdSchema, id);
    const input = parseInput(UpdateArtifactPublicationSchema, body);
    const downloadRefusal = await this.access
      .checkSession(user, sessionId, 'session.artifacts.download')
      .then(
        () => null,
        (error: unknown) => {
          if (error instanceof HttpException) return error;
          throw error;
        },
      );
    return this.db.transaction().execute(async (tx) => {
      const result = await this.publications.update(
        tx,
        user,
        sessionId,
        parseInput(IdSchema, publicationId),
        input,
        () => {
          if (downloadRefusal !== null) throw downloadRefusal;
        },
      );
      await this.audit.recordIn(tx, publicationAudit('artifact.publication_updated', user, result));
      return result;
    });
  }

  /**
   * Rotates a publication credential and audits the rotation.
   *
   * @remarks
   * A rotation issues a new working credential, so it requires the
   * publisher's current artifact download access, like creation.
   *
   * @param user - Authenticated publisher.
   * @param id - Producing session id.
   * @param publicationId - Publication id.
   * @returns Metadata and the replacement bearer shown once.
   */
  @Post('sessions/:id/artifact-publications/:publicationId/rotate')
  @BodylessMutation()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async rotate(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('publicationId') publicationId: string,
  ) {
    const sessionId = parseInput(IdSchema, id);
    await this.access.checkSession(user, sessionId, 'session.artifacts.download');
    return this.db.transaction().execute(async (tx) => {
      const result = await this.publications.rotate(
        tx,
        user,
        sessionId,
        parseInput(IdSchema, publicationId),
      );
      await this.audit.recordIn(
        tx,
        publicationAudit('artifact.publication_updated', user, result.publication, true),
      );
      return result;
    });
  }

  /**
   * Revokes a link, recording the first successful revocation.
   * @param user - Authenticated publisher or session manager.
   * @param id - Producing session id.
   * @param publicationId - Publication id.
   */
  @Delete('sessions/:id/artifact-publications/:publicationId')
  @BodylessMutation()
  @HttpCode(204)
  async revoke(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('publicationId') publicationId: string,
  ): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      const result = await this.publications.revoke(
        tx,
        user,
        parseInput(IdSchema, id),
        parseInput(IdSchema, publicationId),
      );
      if (result !== null)
        await this.audit.recordIn(
          tx,
          publicationAudit('artifact.publication_revoked', user, result),
        );
    });
  }

  /**
   * Reads only the metadata that belongs to a publication credential.
   * @param request - Bearer header and optional sign-in cookie.
   * @param response - Response receiving privacy and quota headers.
   * @returns Public artifact metadata.
   */
  @Get('published-artifact')
  @Public()
  view(@Req() request: Request, @Res({ passthrough: true }) response: Response) {
    return this.deliver(request, response, (token, address, viewer) =>
      this.publications.view(token, address, viewer, request.method === 'GET'),
    );
  }

  /**
   * Streams the same immutable artifact bytes as the private download route.
   * @param request - Bearer header and optional sign-in cookie.
   * @param response - Response receiving download safety headers.
   * @returns The snapshot bytes.
   */
  @Get('published-artifact/content')
  @Public()
  async content(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<StreamableFile> {
    const { metadata, stream } = await this.deliver(request, response, (token, address, viewer) =>
      this.publications.content(token, address, viewer),
    );
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', 'sandbox');
    return new StreamableFile(stream, {
      type: metadata.mediaType,
      disposition: artifactContentDisposition(metadata.name),
      length: metadata.size,
    });
  }

  private async deliver<T>(
    request: Request,
    response: Response,
    read: (
      token: string | undefined,
      address: string,
      viewer: () => Promise<Me | null>,
    ) => Promise<T>,
  ): Promise<T> {
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Robots-Tag', 'noindex');
    response.setHeader('Cache-Control', 'no-store');
    const token = /^Bearer ([^\s]+)$/i.exec(request.get('authorization') ?? '')?.[1];
    const cookie = (request.cookies as Record<string, string> | undefined)?.[SESSION_COOKIE];
    try {
      return await read(token, clientAddress(request, this.config.trustedProxies), () =>
        cookie === undefined ? Promise.resolve(null) : this.auth.userForToken(cookie),
      );
    } catch (error) {
      if (error instanceof LoginThrottledException)
        response.setHeader('Retry-After', error.retryAfterSeconds);
      throw error;
    }
  }
}
