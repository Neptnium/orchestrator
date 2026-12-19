import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import {
  CreateShareLinkSchema,
  ShareLinkTokenSchema,
  type CreatedShareLink,
  type Me,
  type ShareLink,
  type ShareLinkResource,
  type ShareLinks,
} from '@app/protocol';
import type { Request, Response } from 'express';
import { type Selectable, sql } from 'kysely';
import { insertAuditEvent, userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { BodylessMutation, CurrentUser } from '../auth/auth.guard.js';
import { consumeAuthAttempt, LoginThrottledException } from '../auth/auth.service.js';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { apiError } from '../common/api-error.js';
import { parseInput } from '../common/validation.js';
import { DATABASE, type Db, type DbOrTx } from '../db/database.js';
import type { ShareLinksTable } from '../db/schema.js';
import {
  organizationError,
  projectActor,
  resourceId,
} from '../organizations/organization-access.js';
import {
  sessionManageCollaborators,
  sessionMembership,
} from '../organizations/resource-membership.js';
import { effectiveAccess } from '../teams/effective-access.js';
import { activeShareLink, shareLinkSubjects } from './share-link-grants.js';

function resourceFrom(request: Request, id: string): ShareLinkResource {
  return {
    kind: request.path.startsWith('/api/projects/') ? 'project' : 'session',
    resourceId: resourceId(id),
  };
}

function unavailable() {
  return apiError(404, 'Share link is unavailable', { code: 'not_found' });
}

function linkInfo(
  row: Pick<Selectable<ShareLinksTable>, 'id' | 'role' | 'scope' | 'created_at' | 'expires_at'>,
  redemptionCount = 0,
): ShareLink {
  return {
    id: row.id,
    role: row.role,
    scope: row.scope,
    createdAt: row.created_at.toISOString(),
    expiresAt: row.expires_at?.toISOString() ?? null,
    redemptionCount,
  };
}

async function shareScope(db: DbOrTx, resource: ShareLinkResource, user: Me, lock = false) {
  const { kind, resourceId: id } = resource;
  if (kind === 'project') {
    const query = db.selectFrom('projects').select('organization_id').where('id', '=', id);
    const row = await (lock ? query.forUpdate() : query).executeTakeFirst();
    if (row === undefined) throw organizationError('not_found');
    const actor = await projectActor(db, id, user);
    const canManage = actor.projectCreator === true || actor.role === 'owner';
    return {
      organizationId: row.organization_id,
      projectId: id,
      canManage,
      canCreateWrite: canManage && actor.role !== 'viewer',
    };
  }
  const query = db
    .selectFrom('sessions')
    .innerJoin('projects', 'projects.id', 'sessions.project_id')
    .select([
      'projects.organization_id as organizationId',
      'projects.id as projectId',
      sessionManageCollaborators(user.id).as('canManage'),
    ])
    .where('sessions.id', '=', id)
    .where('sessions.role', '!=', 'orchestrator')
    .where(sessionMembership(user.id));
  const row = await (lock ? query.forUpdate('sessions') : query).executeTakeFirst();
  if (row === undefined) throw organizationError('not_found');
  return { ...row, canCreateWrite: row.canManage };
}

function requireManager(resource: ShareLinkResource, canManage: boolean) {
  if (canManage) return;
  if (resource.kind === 'project') throw organizationError('role_required', 'owner');
  throw apiError(403, 'Only the session owner and organization owners can manage invitations', {
    code: 'session_collaborator_manage_forbidden',
  });
}

function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Lists and manages share links and exchanges them for signed-in resource access. */
@Controller('api')
export class ShareLinksController {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
  ) {}

  /**
   * Lists access via links, with link and redemption details for managers.
   * @param user - Signed-in reader.
   * @param id - Target resource id.
   * @param request - Request identifying the target resource kind.
   * @returns Active share links and the caller's provenance.
   */
  @Get(['projects/:id/share-links', 'sessions/:id/share-links'])
  list(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Req() request: Request,
  ): Promise<ShareLinks> {
    const resource = resourceFrom(request, id);
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (tx) => {
        const { organizationId, canManage, canCreateWrite } = await shareScope(tx, resource, user);
        const table = resource.kind === 'project' ? 'projects' : 'sessions';
        const { via } = await tx
          .selectFrom(table)
          .select(effectiveAccess(user.id, { kind: resource.kind, alias: table }).viaLink.as('via'))
          .where('id', '=', resource.resourceId)
          .executeTakeFirstOrThrow();
        const links = canManage
          ? await tx
              .selectFrom('share_links as link')
              .select(['id', 'role', 'scope', 'created_at', 'expires_at'])
              .select(
                sql<number>`(
              select count(*)::int from share_link_redemptions where link_id = link.id
            )`.as('redemptionCount'),
              )
              .where(`link.${resource.kind}_id`, '=', resource.resourceId)
              .where('revoked_at', 'is', null)
              .where((eb) =>
                eb.or([
                  eb('expires_at', 'is', null),
                  eb('expires_at', '>', sql<Date>`statement_timestamp()`),
                ]),
              )
              .orderBy('created_at', 'desc')
              .orderBy('id')
              .execute()
          : [];
        const members =
          canManage && resource.kind === 'project'
            ? await shareLinkSubjects(tx, resource, organizationId)
            : [];
        return {
          canManage,
          canCreateWrite,
          links: links.map((row) => linkInfo(row, row.redemptionCount)),
          members,
          via,
        };
      });
  }

  /**
   * Issues a share link and returns its token once.
   * @param user - Signed-in account creating the link.
   * @param id - Target resource id.
   * @param body - Role, audience and optional lifetime.
   * @param request - Request identifying the resource kind and audit origin.
   * @returns New link metadata and its token.
   */
  @Post(['projects/:id/share-links', 'sessions/:id/share-links'])
  @Header('Cache-Control', 'no-store')
  async create(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() request: Request,
  ): Promise<CreatedShareLink> {
    const resource = resourceFrom(request, id);
    const input = parseInput(CreateShareLinkSchema, body);
    const token = randomBytes(32).toString('base64url');
    return this.db.transaction().execute(async (tx) => {
      const scope = await shareScope(tx, resource, user, true);
      requireManager(resource, scope.canManage);
      if (input.role === 'write' && !scope.canCreateWrite) {
        throw organizationError('role_required', 'member');
      }
      const row = await tx
        .insertInto('share_links')
        .values({
          id: randomUUID(),
          session_id: resource.kind === 'session' ? resource.resourceId : null,
          project_id: resource.kind === 'project' ? resource.resourceId : null,
          token_hash: tokenHash(token),
          role: input.role,
          scope: input.scope,
          expires_at:
            input.expiresInHours === null
              ? null
              : sql<Date>`statement_timestamp() + ${input.expiresInHours} * interval '1 hour'`,
          created_by: user.id,
          revoked_at: null,
          revoked_by: null,
        })
        .returning(['id', 'role', 'scope', 'expires_at', 'created_at'])
        .executeTakeFirstOrThrow();
      await insertAuditEvent(tx, {
        action: 'share_link.created',
        actor: userActor(user),
        target: { kind: resource.kind, id: resource.resourceId },
        organizationId: scope.organizationId,
        outcome: 'success',
        origin: { ip: this.audit.origin(request).ip, userAgent: null },
        metadata: { linkId: row.id },
      });
      return { ...linkInfo(row), token };
    });
  }

  /**
   * Revokes a link and signals open resource streams to recheck access.
   * @param user - Signed-in account revoking the link.
   * @param id - Target resource id.
   * @param shareLinkId - Link id.
   * @param request - Request identifying the resource kind and audit origin.
   */
  @Delete(['projects/:id/share-links/:shareLinkId', 'sessions/:id/share-links/:shareLinkId'])
  @BodylessMutation()
  @HttpCode(204)
  async revoke(
    @CurrentUser() user: Me,
    @Param('id') id: string,
    @Param('shareLinkId') shareLinkId: string,
    @Req() request: Request,
  ): Promise<void> {
    const resource = resourceFrom(request, id);
    const linkId = resourceId(shareLinkId);
    const changed = await this.db.transaction().execute(async (tx) => {
      const scope = await shareScope(tx, resource, user, true);
      requireManager(resource, scope.canManage);
      const link = await tx
        .selectFrom('share_links')
        .select('revoked_at')
        .where('id', '=', linkId)
        .where(`${resource.kind}_id`, '=', resource.resourceId)
        .forUpdate()
        .executeTakeFirst();
      if (link === undefined) throw unavailable();
      if (link.revoked_at !== null) return;
      await tx
        .updateTable('share_links')
        .set({ revoked_by: user.id, revoked_at: sql<Date>`statement_timestamp()` })
        .where('id', '=', linkId)
        .execute();
      await insertAuditEvent(tx, {
        action: 'share_link.revoked',
        actor: userActor(user),
        target: { kind: resource.kind, id: resource.resourceId },
        organizationId: scope.organizationId,
        outcome: 'success',
        origin: { ip: this.audit.origin(request).ip, userAgent: null },
        metadata: { linkId },
      });
      return scope.projectId;
    });
    if (changed !== undefined) this.signal(resource, changed);
  }

  /**
   * Grants resource access to the signed-in redeemer while the link and its audience remain valid.
   * @param user - Signed-in redeemer.
   * @param body - JSON envelope with the link token.
   * @param request - Request carrying the audit origin.
   * @param response - Response for setting the throttle retry header.
   * @returns The resource to open.
   */
  @Post('share-links/redeem')
  @HttpCode(200)
  async redeem(
    @CurrentUser() user: Me,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ShareLinkResource> {
    try {
      await consumeAuthAttempt(this.db, `share-link:${user.id}`, {
        limit: 10,
        message: 'Too many share link attempts. Wait a minute, then try again.',
      });
    } catch (error) {
      if (error instanceof LoginThrottledException) {
        response.setHeader('Retry-After', error.retryAfterSeconds);
      }
      throw error;
    }
    const token = ShareLinkTokenSchema.safeParse(
      body !== null && typeof body === 'object' && 'token' in body ? body.token : undefined,
    );
    if (!token.success) throw unavailable();

    const { resource, projectId } = await this.db.transaction().execute(async (tx) => {
      const locked = await tx
        .selectFrom('share_links')
        .select('id')
        .where('token_hash', '=', tokenHash(token.data))
        .forUpdate()
        .executeTakeFirst();
      if (locked === undefined) throw unavailable();
      const link = await tx
        .selectFrom('share_links as link')
        .leftJoin('sessions', 'sessions.id', 'link.session_id')
        .innerJoin('projects', (join) =>
          join.on(sql<boolean>`projects.id = coalesce(link.project_id, sessions.project_id)`),
        )
        .select(['link.session_id', 'projects.id as projectId', 'projects.organization_id'])
        .where('link.id', '=', locked.id)
        .where(sql<boolean>`(link.session_id is null or sessions.role <> 'orchestrator')`)
        .where(activeShareLink(user.id, sql.ref('projects.organization_id')))
        .executeTakeFirst();
      if (link === undefined) throw unavailable();
      const resource: ShareLinkResource =
        link.session_id === null
          ? { kind: 'project', resourceId: link.projectId }
          : { kind: 'session', resourceId: link.session_id };
      await tx
        .insertInto('share_link_redemptions')
        .values({ link_id: locked.id, user_id: user.id })
        .onConflict((conflict) =>
          conflict
            .columns(['link_id', 'user_id'])
            .doUpdateSet({ last_used_at: sql<Date>`statement_timestamp()` }),
        )
        .execute();
      await insertAuditEvent(tx, {
        action: 'share_link.redeemed',
        actor: userActor(user),
        target: { kind: resource.kind, id: resource.resourceId },
        organizationId: link.organization_id,
        outcome: 'success',
        origin: { ip: this.audit.origin(request).ip, userAgent: null },
        metadata: { linkId: locked.id },
      });
      return { resource, projectId: link.projectId };
    });
    this.signal(resource, projectId);
    return resource;
  }

  private signal(resource: ShareLinkResource, projectId: string) {
    if (resource.kind === 'session') {
      this.bus.publish('session.changed', { sessionId: resource.resourceId });
    }
    this.bus.publish('project.access_changed', { projectId });
    this.bus.publish('project.changed', { projectId });
  }
}
