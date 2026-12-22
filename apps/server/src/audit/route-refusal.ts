import {
  type AuditAction,
  CreateProjectRequestSchema,
  ImportEnvironmentRequestSchema,
  IdSchema,
  InviteSessionCollaboratorSchema,
  type Me,
  PermissionAnswerRequestSchema,
  type RouteAccess,
  SessionConfigRequestSchema,
  agentOptionsAuditValue,
  UpdateAutomationRequestSchema,
  UpdateProjectRequestSchema,
} from '@app/protocol';
import type { Request } from 'express';
import {
  type AuditEntry,
  auditFailureOf,
  type PendingAuditEntry,
  userActor,
} from './audit-record.js';
import { collaboratorMetadata } from './collaborator-metadata.js';
import type { AuditService } from './audit.service.js';
import { projectChanges, repositoryAddress } from './project-changes.js';

const routes: Partial<Record<string, readonly [AuditAction, AuditEntry['target']['kind']]>> = {
  'POST /api/sso/saml': ['saml.provider_create', 'identity_provider'],
  'PUT /api/sso/saml/:id/metadata': ['saml.provider_update', 'identity_provider'],
  'DELETE /api/sso/saml/:id': ['saml.provider_delete', 'identity_provider'],
  'POST /api/organizations/:id/provisioning/credential': ['scim.credential_issue', 'provisioning'],
  'DELETE /api/organizations/:id/provisioning/credential': [
    'scim.credential_revoke',
    'provisioning',
  ],
  'PUT /api/organizations/:id/provisioning/role-mappings': ['scim.mappings_update', 'provisioning'],
  'PUT /api/organizations/:id/provisioning/allowed-domains': [
    'scim.domains_update',
    'provisioning',
  ],
  'PATCH /api/projects/:id/access': ['project.access_update', 'project'],
  'PUT /api/projects/:id/environment/:name': ['environment.variable_set', 'project'],
  'POST /api/projects/:id/environment/import': ['environment.import', 'project'],
  'DELETE /api/projects/:id/environment/:name': ['environment.variable_delete', 'project'],
  'POST /api/projects/:id/automations': ['automation.create', 'automation'],
  'PATCH /api/automations/:id': ['automation.update', 'automation'],
  'DELETE /api/automations/:id': ['automation.delete', 'automation'],
  'POST /api/sessions/:id/handoff/transfer': ['session.handoff_request', 'session'],
  'POST /api/sessions/:id/handoff/accept': ['session.handoff_accept', 'session'],
  'POST /api/sessions/:id/handoff/decline': ['session.handoff_decline', 'session'],
  'POST /api/sessions/:id/handoff/cancel': ['session.handoff_cancel', 'session'],
  'POST /api/sessions/:id/handoff/continuation': ['session.continuation_request', 'session'],
  'POST /api/sessions/:id/handoff/continuation/start': ['session.continuation_start', 'session'],
  'POST /api/sessions/:id/config': ['session.config_update', 'session'],
  'POST /api/sessions/:id/collaborators': ['session.collaborator_add', 'session'],
  'DELETE /api/sessions/:id/collaborators/:userId': ['session.collaborator_remove', 'session'],
  'DELETE /api/source-control/connections/:id': [
    'source_control.connection_remove',
    'source_control_connection',
  ],
};

const lifecycleRoutes: Partial<Record<string, AuditAction>> = {
  'PUT /api/organizations/:id/data/retention': 'data.retention.update',
  'POST /api/organizations/:id/data/exports': 'data.export.request',
  'POST /api/organizations/:id/data/exports/:exportId/link': 'data.export.link',
};

type RefusalEvent = Pick<
  PendingAuditEntry,
  'action' | 'target' | 'metadata' | 'projectId' | 'organizationId'
>;

/**
 * Records audited writes denied before their handlers run, without logging secret request data.
 * @param audit - Audit log writer.
 * @param rule - Access rule checked by the guard.
 * @param request - HTTP request supplying the operation and its target.
 * @param user - Authenticated actor.
 * @param error - Refusal thrown by the access check.
 */
export async function recordRouteRefusal(
  audit: AuditService,
  rule: RouteAccess,
  request: Request,
  user: Me,
  error: unknown,
): Promise<void> {
  const parsedId = IdSchema.safeParse(request.params['id'] ?? request.params['sessionId']);
  const id = parsedId.success ? parsedId.data : null;
  const key = `${rule.method} ${rule.path}`;
  const events = refusalEvents(key, id, request, user);
  const failure = auditFailureOf(error);
  const denied = failure.outcome === 'denied' || failure.metadata['status'] === 404;
  if (events.length === 0 && denied && (rule.method !== 'GET' || rule.callback)) {
    await audit.record({
      action: 'access.denied',
      actor: userActor(user),
      ...refusalScope(rule.resolver, id, request, user),
      origin: audit.origin(request),
      outcome: 'denied',
      metadata: { route: key, ...failure.metadata },
    });
    return;
  }
  for (const event of events) {
    await audit.record({
      ...event,
      actor: userActor(user),
      outcome: failure.outcome,
      origin: audit.origin(request),
      metadata: {
        ...event.metadata,
        ...failure.metadata,
        // Keep the connection removal audit's existing error code.
        ...(event.action === 'source_control.connection_remove' &&
        failure.metadata['status'] === 403
          ? { code: 'admin_required' }
          : {}),
      },
    });
  }
}

function refusalScope(
  resolver: RouteAccess['resolver'],
  id: string | null,
  request: Request,
  user: Me,
): Pick<RefusalEvent, 'target' | 'projectId' | 'organizationId'> {
  switch (resolver) {
    case 'organization':
      return { target: { kind: 'organization', id }, organizationId: id };
    case 'organization_body': {
      const body = request.body as { organizationId?: unknown } | null | undefined;
      const organizationId =
        IdSchema.safeParse(body?.organizationId).data ?? user.currentOrganization?.id ?? null;
      return { target: { kind: 'project', id: null }, organizationId };
    }
    case 'body_project': {
      const body = request.body as { projectId?: unknown } | null | undefined;
      return {
        target: { kind: 'session', id: null },
        projectId: IdSchema.safeParse(body?.projectId).data,
      };
    }
    case 'project':
    case 'session':
    case 'sandbox':
    case 'cue':
    case 'automation':
    case 'review':
    case 'artifact':
      return { target: { kind: resolver, id } };
    default:
      return { target: { kind: 'instance', id: null } };
  }
}

function refusalEvents(key: string, id: string | null, request: Request, user: Me): RefusalEvent[] {
  switch (key) {
    case 'POST /api/projects': {
      const { data } = CreateProjectRequestSchema.safeParse(request.body);
      return data === undefined
        ? []
        : [
            {
              action: 'project.create',
              target: { kind: 'project', id: null },
              organizationId: data.organizationId ?? user.currentOrganization?.id ?? null,
              metadata: { name: data.name, repoUrl: repositoryAddress(data.repoUrl) },
            },
          ];
    }
    case 'PATCH /api/projects/:id': {
      const { data } = UpdateProjectRequestSchema.safeParse(request.body);
      return id === null || data === undefined
        ? []
        : projectChanges(data, null).map((change) => ({
            ...change,
            target: { kind: 'project', id },
          }));
    }
    case 'POST /api/sessions/:id/permissions/:requestId': {
      const { data } = PermissionAnswerRequestSchema.safeParse(request.body);
      const requestId = request.params['requestId'];
      return data === undefined || typeof requestId !== 'string'
        ? []
        : [
            {
              action: data.decision === 'allow' ? 'permission.approve' : 'permission.deny',
              target: { kind: 'session', id },
              metadata: {
                requestId,
                channel: 'web',
                optionId: data.optionId,
                submitted: data.decision,
              },
            },
          ];
    }
    default: {
      const lifecycle = lifecycleRoutes[key];
      if (lifecycle !== undefined) {
        return [
          {
            action: lifecycle,
            target: { kind: 'organization', id },
            organizationId: id,
          },
        ];
      }
      const route = routes[key];
      if (route === undefined) return [];
      const [action, kind] = route;
      if (action === 'automation.create' && id !== null) {
        return [{ action, target: { kind, id: null }, projectId: id, metadata: { projectId: id } }];
      }
      return [
        {
          action,
          target: { kind, id },
          organizationId: kind === 'provisioning' ? id : undefined,
          metadata: refusalMetadata(action, request),
        },
      ];
    }
  }
}

function refusalMetadata(
  action: AuditAction,
  request: Request,
): NonNullable<AuditEntry['metadata']> {
  switch (action) {
    case 'environment.variable_set':
    case 'environment.variable_delete': {
      const name = request.params['name'];
      return typeof name === 'string' ? { name } : {};
    }
    case 'environment.import': {
      const { data } = ImportEnvironmentRequestSchema.safeParse(request.body);
      return data === undefined ? {} : { names: data.variables.map(({ name }) => name) };
    }
    case 'automation.update': {
      const { data } = UpdateAutomationRequestSchema.safeParse(request.body);
      return data === undefined ? {} : { fields: Object.keys(data) };
    }
    case 'session.collaborator_add':
      return collaboratorMetadata(
        InviteSessionCollaboratorSchema.safeParse(request.body).data?.userId,
      );
    case 'session.collaborator_remove':
      return collaboratorMetadata(IdSchema.safeParse(request.params['userId']).data);
    case 'session.config_update': {
      const { data } = SessionConfigRequestSchema.safeParse(request.body);
      if (data === undefined) return {};
      // Audit metadata takes no objects: the options as `name=value` strings.
      const { agentOptions, ...settings } = data;
      return {
        fields: Object.keys(data),
        ...settings,
        ...(agentOptions === undefined
          ? {}
          : { agentOptions: agentOptionsAuditValue(agentOptions) }),
      };
    }
    default:
      return {};
  }
}
