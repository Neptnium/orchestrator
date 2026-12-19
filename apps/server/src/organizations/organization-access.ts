import { BadRequestException, type HttpException, Inject, Injectable } from '@nestjs/common';
import {
  accessDenial,
  AUTHORIZATION_MATRIX,
  IdSchema,
  isAllowed,
  ROUTE_ACCESS,
  ORGANIZATION_ERROR_HTTP_STATUS,
  type AuthorizationAction,
  type AuthorizationActor,
  type Me,
  type OrganizationErrorCode,
  type OrganizationRole,
  type RouteAccess,
} from '@app/protocol';
import type { Request } from 'express';
import { apiError } from '../common/api-error.js';
import { effectiveAccess } from '../teams/effective-access.js';
import { DATABASE, type Db, type DbOrTx } from '../db/database.js';
import { requireSessionWriteAccess } from './resource-membership.js';

const messages: Record<OrganizationErrorCode, string> = {
  not_found: 'Resource not found',
  role_required: 'An organization role is required',
  instance_admin_required: 'Instance admin access is required',
  last_owner: 'The organization must have an owner',
  already_member: 'The account is already a member',
  account_exists: 'The account already exists',
  invitation_not_found: 'Invitation not found',
  invitation_expired: 'The invitation has expired',
  invitation_revoked: 'The invitation has been revoked',
  invitation_used: 'The invitation has already been used',
  invitation_email_mismatch: 'The invitation belongs to another email address',
  grant_exists: 'The repository grant already exists',
  limit_reached: 'The organization has reached the limit',
  instance_admin_member: 'An instance administrator account cannot be removed',
};

/**
 * Returns the HTTP error for a refusal defined by the organization contract.
 *
 * @param code - Refusal code from the protocol.
 * @param requiredRole - Minimum role for a role refusal.
 * @returns The exception with the HTTP status and API body.
 */
export function organizationError(
  code: OrganizationErrorCode,
  requiredRole?: OrganizationRole,
): HttpException {
  return apiError(ORGANIZATION_ERROR_HTTP_STATUS[code], messages[code], {
    code,
    ...(requiredRole === undefined ? {} : { requiredRole }),
  });
}

/**
 * Applies the management action to provider callback requests that use browser redirects.
 *
 * @param user - Account resolved from the callback's login cookie.
 * @returns True when the account can manage an instance source control connection.
 */
export function mayManageSourceControl(user: Me | null): user is Me {
  return (
    user !== null &&
    isAllowed({ role: null, instanceAdmin: user.admin === true }, 'source_control.manage')
  );
}

/**
 * Reads the action of an HTTP route whose authorization is rechecked outside Nest.
 *
 * @param path - Registered GET route pattern.
 * @returns The route’s configured action.
 * @throws Error when no corresponding route action exists.
 */
export function routeAction(path: string): AuthorizationAction {
  const action = ROUTE_ACCESS.find((rule) => rule.method === 'GET' && rule.path === path)?.action;
  if (action === undefined || action === null) throw new Error(`Missing access action for ${path}`);
  return action;
}

/**
 * Reads the caller's role and verifies that the named organization exists.
 *
 * @param db - Database or transaction.
 * @param organizationId - Organization in scope.
 * @param user - Authenticated caller.
 * @returns The caller’s current role and instance admin flag.
 * @throws HttpException when the organization does not exist.
 */
export async function organizationActor(
  db: DbOrTx,
  organizationId: string,
  user: Pick<Me, 'id' | 'admin'>,
): Promise<AuthorizationActor> {
  const row = await db
    .selectFrom('organizations')
    .leftJoin('organization_members as membership', (join) =>
      join
        .onRef('membership.organization_id', '=', 'organizations.id')
        .on('membership.user_id', '=', user.id),
    )
    .leftJoin('users as account', 'account.id', 'membership.user_id')
    .select(['membership.role', 'account.disabled_at'])
    .where('organizations.id', '=', resourceId(organizationId))
    .executeTakeFirst();
  if (row === undefined) throw organizationError('not_found');
  if (row.disabled_at !== null) return { instanceAdmin: false, role: null };
  return { instanceAdmin: user.admin === true, role: row.role };
}

/**
 * Resolves the actor of a visible project using the same membership predicate as project lists.
 * @param db - Database or transaction.
 * @param projectId - Project in scope.
 * @param user - Account requesting project access.
 * @param allowShareLink - Whether this operation accepts link-only project readers.
 * @returns The organization role and project creator flag.
 * @throws HttpException when the project is missing or hidden from the caller.
 */
export async function projectActor(
  db: DbOrTx,
  projectId: string,
  user: Pick<Me, 'id' | 'admin'>,
  allowShareLink = false,
): Promise<AuthorizationActor> {
  const access = effectiveAccess(user.id, { kind: 'project', alias: 'projects' });
  const row = await db
    .selectFrom('projects')
    .leftJoin('organization_members as membership', (join) =>
      join
        .onRef('membership.organization_id', '=', 'projects.organization_id')
        .on('membership.user_id', '=', user.id),
    )
    .select(['membership.role', 'projects.owner_id', access.read.as('memberAccess')])
    .where('projects.id', '=', resourceId(projectId))
    .where(allowShareLink ? access.visibility : access.read)
    .executeTakeFirst();
  if (row === undefined) throw organizationError('not_found');
  return {
    instanceAdmin: user.admin === true,
    role: row.memberAccess ? row.role : 'viewer',
    projectCreator: row.memberAccess && row.owner_id === user.id,
  };
}

/**
 * Enforces an action using the protocol's matrix and error codes.
 *
 * @param actor - Caller’s role in scope and instance admin flag.
 * @param action - Action to authorize.
 * @throws HttpException when the matrix refuses the caller.
 */
export function requireAction(actor: AuthorizationActor, action: AuthorizationAction): void {
  const denial = accessDenial(actor, action);
  if (denial === null) return;
  if (denial === 'instance_admin_required' && action.startsWith('source_control.')) {
    throw apiError(403, 'Only an admin manages source control connections', {
      code: 'admin_required',
    });
  }
  throw organizationError(
    denial,
    denial === 'role_required'
      ? (AUTHORIZATION_MATRIX[action].minimumRole ?? undefined)
      : undefined,
  );
}

/**
 * Validates an id from a resource path before querying Postgres.
 *
 * @param value - Unvalidated resource id.
 * @returns The validated UUID.
 * @throws BadRequestException for an invalid UUID.
 */
export function resourceId(value: unknown): string {
  const result = IdSchema.safeParse(value);
  if (!result.success) throw new BadRequestException('Invalid resource id');
  return result.data.toLowerCase();
}

/**
 * Resolves the deployment organization and checks an optional explicit scope.
 *
 * @param user - Caller with the deployment organization.
 * @param explicit - Organization id supplied by the request.
 * @returns The organization id in scope, or null for a caller without organization context.
 * @throws HttpException when the explicit id does not match the deployment organization.
 */
export function selectedOrganization(
  user: Pick<Me, 'currentOrganization'>,
  explicit?: string,
): string | null {
  const id = user.currentOrganization?.id ?? null;
  if (explicit !== undefined && resourceId(explicit) !== id) throw organizationError('not_found');
  return id;
}

function filterId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const parsed = IdSchema.safeParse(value);
  if (!parsed.success) throw new BadRequestException('Invalid organization or session filter');
  return parsed.data;
}

/** Resolves project authorization for HTTP requests and long-lived streams. */
@Injectable()
export class OrganizationAccess {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  /**
   * Resolves and enforces the route's project, organization or instance action.
   *
   * @param rule - Rule for the matched HTTP route.
   * @param req - Request carrying the resource selectors.
   * @param user - Authenticated caller.
   * @returns A promise that resolves when the route has been authorized.
   * @throws HttpException if the route action is refused.
   */
  async checkRoute(rule: RouteAccess, req: Request, user: Me): Promise<void> {
    const { action, resolver } = rule;
    if (resolver === 'runner_token') {
      throw apiError(401, 'This route requires runner credentials', {
        code: 'runner_token_required',
      });
    }
    if (action === null) return;
    if (resolver === 'instance') {
      if ((action === 'instance.sso.read' || action === 'instance.sso.manage') && !user.admin)
        throw apiError(403, 'Only an admin manages identity providers', { code: 'admin_required' });
      requireAction({ instanceAdmin: user.admin === true, role: null }, action);
      return;
    }
    const { id, scope, sessionId } = req.params;
    const projectFilter = req.query['projectId'];
    const queryOrganization = req.query['organizationId'];
    switch (resolver) {
      case 'organization':
        return this.checkOrganization(
          user,
          selectedOrganization(user, resourceId(id)),
          action,
          true,
        );
      case 'organization_body':
        return this.checkOrganization(
          user,
          selectedOrganization(user, filterId(bodyField(req, 'organizationId'))),
          action,
          true,
        );
      case 'organization_filter':
        return this.checkOrganization(
          user,
          selectedOrganization(user, filterId(queryOrganization)),
          action,
        );
      case 'audit_filter': {
        const filter = filterId(queryOrganization);
        if (user.admin) return;
        const organization = selectedOrganization(user, filter);
        if (
          organization === null ||
          !isAllowed(await organizationActor(this.db, organization, user), action)
        )
          throw apiError(403, 'An administrator must read the audit log', {
            code: 'admin_required',
          });
        return;
      }
      case 'project':
        return this.checkProject(
          user,
          resourceId(id),
          action,
          rule.method === 'GET' &&
            [
              '/api/projects/:id',
              '/api/projects/:id/avatar',
              '/api/projects/:id/board',
              '/api/projects/:id/share-links',
            ].includes(rule.path),
        );
      case 'project_scope':
        if (scope === 'none') return;
        return this.checkProject(user, resourceId(scope), action, true);
      case 'body_project': {
        const projectId = bodyField(req, 'projectId');
        if (projectId === undefined || projectId === null) return;
        return this.checkProject(user, resourceId(projectId), action);
      }
      case 'project_filter':
      case 'artifact_filter': {
        const organization = filterId(queryOrganization);
        const session =
          resolver === 'artifact_filter' ? filterId(req.query['sessionId']) : undefined;
        if (session !== undefined) {
          const row = await this.checkSession(user, session, action);
          if (
            (projectFilter !== undefined && projectFilter !== (row.project_id ?? 'none')) ||
            (organization !== undefined && organization !== row.organization_id)
          ) {
            throw new BadRequestException('Artifact filters disagree with the session');
          }
          return;
        }
        if (
          projectFilter === 'none' &&
          (rule.path === '/api/sessions' || rule.path === '/api/artifacts')
        )
          return;
        if (projectFilter !== undefined)
          return this.checkProject(
            user,
            resourceId(projectFilter),
            action,
            rule.method === 'GET' &&
              (rule.path === '/api/sessions' || rule.path === '/api/artifacts'),
          );
        return this.checkOrganization(user, selectedOrganization(user, organization), action);
      }
      case 'session': {
        // Invitation mutations check ownership or self-removal in the service.
        const invitationMutation =
          rule.method === 'POST'
            ? rule.path === '/api/sessions/:id/collaborators'
            : rule.path === '/api/sessions/:id/collaborators/:userId';
        await this.checkSession(
          user,
          resourceId(id ?? sessionId),
          invitationMutation ||
            // ResourceRequestsService.decide requires a session writer or an organization admin.
            (rule.method === 'POST' &&
              rule.path === '/api/sessions/:id/resource-requests/:requestId') ||
            (rule.method !== 'GET' &&
              (rule.path.startsWith('/api/sessions/:id/teams') ||
                rule.path.startsWith('/api/sessions/:id/share-links')))
            ? 'session.read'
            : action,
          rule.method === 'POST' && rule.path === '/api/sessions/:id/prompts',
          rule.method === 'GET' && action === 'session.read',
        );
        return;
      }
      case 'cue':
      case 'automation': {
        const row = await this.db
          .selectFrom(resolver === 'cue' ? 'cues' : 'automations')
          .select('project_id')
          .where('id', '=', resourceId(id))
          .executeTakeFirst();
        if (row === undefined) throw organizationError('not_found');
        return this.checkProject(user, row.project_id, action);
      }
      case 'sandbox': {
        const row = await this.db
          .selectFrom('sessions')
          .select('id')
          .where('sandbox_id', '=', resourceId(id))
          .executeTakeFirst();
        if (row === undefined) throw organizationError('not_found');
        await this.checkSession(user, row.id, action);
        return;
      }
      case 'review':
      case 'artifact': {
        const table = resolver === 'review' ? 'review_runs' : 'artifacts';
        const row = await this.db
          .selectFrom(table)
          .select('session_id')
          .where('id', '=', resourceId(id))
          .executeTakeFirst();
        if (row === undefined) throw organizationError('not_found');
        await this.checkSession(user, row.session_id, action);
        return;
      }
      default:
        throw new Error(`Missing access resolver for ${rule.method} ${rule.path}`);
    }
  }

  /**
   * Checks an action on a project against the caller's current membership.
   *
   * @param user - Authenticated caller.
   * @param projectId - Project in scope.
   * @param action - Action to authorize.
   * @param allowShareLink - Whether this route accepts link-only project readers.
   * @throws HttpException if the project is missing or the action is refused.
   */
  async checkProject(
    user: Me,
    projectId: string,
    action: AuthorizationAction,
    allowShareLink = false,
  ): Promise<void> {
    requireAction(await projectActor(this.db, projectId, user, allowShareLink), action);
  }

  /**
   * Checks a session action, including ownership for personal sessions and orchestrators.
   *
   * @param user - Authenticated caller.
   * @param sessionId - Session in scope.
   * @param action - Action to authorize.
   * @param isPrompt - Whether this operation accepts a session Write link.
   * @param allowLinkRead - Whether the read path accepts share links.
   * @returns The project and organization selectors for the authorized session.
   * @throws HttpException if the session is missing or the action is refused.
   */
  async checkSession(
    user: Me,
    sessionId: string,
    action: AuthorizationAction,
    isPrompt = false,
    allowLinkRead = action === 'session.read',
  ): Promise<{
    project_id: string | null;
    organization_id: string | null;
  }> {
    const write =
      action === 'session.prompt' ||
      action === 'session.manage' ||
      action === 'session.approve_permission' ||
      action === 'session.browser.control' ||
      action === 'session.preview';
    if (write) await requireSessionWriteAccess(this.db, resourceId(sessionId), user.id, isPrompt);
    const access = effectiveAccess(user.id, { kind: 'session', alias: 'sessions' });
    const row = await this.db
      .selectFrom('sessions')
      .leftJoin('projects', 'projects.id', 'sessions.project_id')
      .leftJoin('organization_members as session_membership', (join) =>
        join
          .onRef('session_membership.organization_id', '=', 'projects.organization_id')
          .on('session_membership.user_id', '=', user.id),
      )
      .select([
        'sessions.project_id',
        'projects.owner_id as project_owner_id',
        'projects.organization_id',
        'session_membership.role',
      ])
      .select([
        (allowLinkRead || isPrompt ? access.visibility : access.read).as('can_read'),
        access.read.as('member_access'),
      ])
      .where('sessions.id', '=', resourceId(sessionId))
      .executeTakeFirst();
    if (row === undefined || !row.can_read) throw organizationError('not_found');
    if (!write && row.project_id !== null) {
      if (action === 'session.read' && !row.member_access) return row;
      requireAction(
        {
          role: row.role,
          instanceAdmin: user.admin === true,
          projectCreator: row.project_owner_id === user.id,
        },
        action,
      );
    }
    return row;
  }

  private async checkOrganization(
    user: Me,
    organizationId: string | null,
    action: AuthorizationAction,
    required = false,
  ): Promise<void> {
    if (organizationId === null) {
      if (required) throw organizationError('not_found');
      return;
    }
    requireAction(await organizationActor(this.db, organizationId, user), action);
  }
}

function bodyField(req: Request<unknown, unknown, unknown>, key: string): unknown {
  return req.body !== null && typeof req.body === 'object' && key in req.body
    ? (req.body as Record<string, unknown>)[key]
    : undefined;
}
