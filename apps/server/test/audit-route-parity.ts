import { TeamsService } from '../src/teams/teams.service.js';
import { KillSwitchService } from '../src/kill-switch/kill-switch.service.js';
import { ResourceRequestsService } from '../src/sandboxes/resource-requests.service.js';
import { AdminSandboxesController } from '../src/sandboxes/admin-sandboxes.controller.js';
import { AdminSandboxesService } from '../src/sandboxes/admin-sandboxes.service.js';
import { MemoryService } from '../src/memory/memory.service.js';
import { MergeService } from '../src/pull-requests/merge.service.js';
import { PullRequestEditService } from '../src/pull-requests/pull-request-edit.service.js';
import { ContextService } from '../src/context/context.service.js';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ModulesContainer } from '@nestjs/core';
import { ROUTE_ACCESS } from '@app/protocol';
import { expect } from 'vitest';
import { AgentAccountsService } from '../src/agent-accounts/agent-accounts.service.js';
import { AgentLoginsService } from '../src/agent-accounts/agent-logins.service.js';
import { SessionsService } from '../src/sessions/sessions.service.js';
import { SessionHandoffController } from '../src/sessions/session-handoff.controller.js';
import { auditPermissionAnswer } from '../src/audit/permission-answer.js';
import { BudgetsService } from '../src/budgets/budgets.service.js';
import { DataDeletion } from '../src/data-lifecycle/data-deletion.js';
import { DataExports } from '../src/data-lifecycle/data-exports.js';
import { LifecycleSettings } from '../src/data-lifecycle/data-settings.js';
import { EnvironmentService } from '../src/environment/environment.service.js';
import { OrganizationSecretsService } from '../src/environment/organization-secrets.service.js';
import { GitHubAppFlowService } from '../src/github/github-app-flow.service.js';
import { ScimController } from '../src/scim/scim.controller.js';
import { ScimService } from '../src/scim/scim.service.js';
import { SamlService } from '../src/sso/saml.service.js';

// Operational writes and transient handshakes do not change security configuration.
// These exact route keys are checked against the registered controllers.
const exceptions: Readonly<Record<string, string>> = {
  'POST /api/agent-accounts/:id/models':
    'Refreshes model metadata using an account the caller can use.',
  'POST /api/runner/sessions/:sessionId/context':
    'Lists, reads or searches context documents; records read counts only.',
  'POST /api/auth/saml/:slug/start':
    'Creates only an expiring SAML request; the callback audits sign-in.',
  'POST /api/auth/sso/:slug/start':
    'Creates only an expiring OIDC flow; the callback audits sign-in.',
  'POST /api/invitations/preview': 'Reads a pending invitation; only the request quota is updated.',
  'POST /api/source-control/github/manifest':
    'Creates an expiring flow; the callback audits App creation.',
  'GET /api/source-control/github/manifest/form': 'Marks the transient manifest form as served.',
  'POST /api/source-control/gitlab/:id/authorize':
    'Creates an expiring OAuth flow; the callback audits connection authorization.',
  'POST /api/runner/agent-logins/:id/prompt': 'Updates progress of the pending sign-in.',
  'POST /api/runner/agent-logins/:id/code':
    'Consumes the already sealed code for the pending sign-in.',
  'POST /api/runner/sessions/:sessionId/turn-admission':
    'Checks the current budget and event watermark for an authenticated runner.',
  'POST /api/runner/sessions/:id/artifacts': 'Stores a session output through runner admission.',
  'POST /api/webhooks/github': 'Signed provider event intake; synchronizes repo and session state.',
  'POST /api/webhooks/github/:id': 'Signed provider event intake for a registered connection.',
  'POST /api/egress/decisions': 'Evaluates network policy without changing it.',
  'POST /api/attachments': 'Stages user input for a session, subject to ownership and quotas.',
  'DELETE /api/artifacts/:id': 'Deletes an output of a session the caller can manage.',
  'POST /api/onboarding/dismiss': 'Saves the caller’s Home onboarding preference.',
  'PUT /api/sessions/:id/workspace/viewed': 'Updates the caller’s private review progress.',
  'DELETE /api/sessions/:id/workspace/viewed': 'Clears the caller’s private review progress.',
  'POST /api/notifications/read': 'Changes the caller’s inbox read markers.',
  'DELETE /api/notifications': 'Clears the caller’s inbox.',
  'DELETE /api/notifications/groups/:sessionId': 'Clears one session group in the caller’s inbox.',
  'POST /api/automations/preview':
    'Calculates a schedule without creating or changing an automation.',
  'POST /api/projects/:id/task-sync/rules/:ruleId/sync':
    'Polls a Task Sync rule now; its settings are unchanged (rule changes are audited).',
  'POST /api/projects/:id/task-sync/items/:itemId/retry':
    'Retries a synced issue’s session or write-back; no setting changes.',
  'PATCH /api/sessions/:id': 'Changes session metadata or per-session workflow toggles.',
  'POST /api/sessions/:id/agent-recovery/:turnId':
    'Records the retry along with the queued prompt.',
  'POST /api/sessions/:id/prompts': 'Queues work in the session command history.',
  'DELETE /api/sessions/:id/prompts/:commandId': 'Withdraws a pending session command.',
  'PATCH /api/sessions/:id/prompts/:commandId': 'Edits author-owned work in the session history.',
  'PUT /api/sessions/:id/prompts/order': 'Reorders pending work in the session history.',
  'POST /api/sessions/:id/tasks/:taskId/stop': 'Stops a task via the session command history.',
  'POST /api/sessions/:id/cancel': 'Cancels a turn via the session command history.',
  'POST /api/sessions/:id/stop': 'Requests the ordinary sandbox lifecycle stop.',
  'DELETE /api/sessions/:id': 'Deletes a session the caller can manage.',
  'POST /api/sessions/:id/browser/commands': 'Drives the authorized live session browser.',
  'POST /api/sessions/:id/cues/:cueId/run': 'Queues work via the session command history.',
  'POST /api/sessions/:id/scripts/:commandId/stop': 'Stops work via the session command history.',
  'POST /api/sessions/:id/reviews': 'Requests a review tracked in the review history.',
  'POST /api/reviews/:id/cancel': 'Cancels a review run in the review history.',
  'POST /api/reviews/:id/deliver': 'Delivers review feedback through the session command history.',
  'PATCH /api/reviews/:id': 'Changes the workflow state of a review run.',
  'POST /api/sessions/:id/pull-request':
    'Opens or adopts a pull request in the provider and session history.',
  'PUT /api/pins/:kind/:id': 'Pins a sidebar item for the caller.',
  'DELETE /api/pins/:kind/:id': 'Unpins a sidebar item for the caller.',
  'PATCH /api/pins/order': 'Changes the caller’s sidebar pin order.',
  'POST /api/artifacts/:id/comments': 'Stores feedback in the artifact comment history.',
  'PATCH /api/artifacts/:id/comments/:threadId': 'Updates the artifact comment history.',
  'POST /api/artifacts/:id/comments/:threadId/send':
    'Queues an ordinary prompt in the session command history.',
  'PUT /api/sessions/:id/presence/:pageId': 'Refreshes an expiring viewer heartbeat.',
  'DELETE /api/sessions/:id/presence/:pageId':
    'Removes the caller’s viewer heartbeat and page lease.',
  'PUT /api/sessions/:id/composer-lease/:pageId': 'Acquires or renews an expiring composer lease.',
  'DELETE /api/sessions/:id/composer-lease/:pageId':
    'Releases the caller’s temporary composer lease.',
  'POST /api/sessions/:id/workspace/threads': 'Stores feedback in the workspace review discussion.',
  'PATCH /api/sessions/:id/workspace/threads/:threadId': 'Updates the workspace review discussion.',
  'POST /api/sessions/:id/workspace/threads/:threadId/send':
    'Queues an ordinary prompt in the session command history.',
  'POST /api/sessions/:id/workspace/threads/send-selection':
    'Queues a selection as an ordinary prompt in the session command history.',
};

const stateChangingGets = new Set([
  ...ROUTE_ACCESS.filter(({ callback, origin }) => callback && origin === undefined).map(
    ({ path }) => path,
  ),
  '/api/auth/sso/:slug/callback',
  '/api/audit/events/export',
  '/api/auth/me/data/downloads/:exportId',
]);

interface AuditDelegate {
  call: string;
  target: object;
  method: string;
  next?: AuditDelegate;
}

const scimCredential = {
  call: 'this.scim.credential(',
  target: ScimService.prototype,
  method: 'credential',
};
const scimWrite = {
  call: 'this.write(',
  target: ScimController.prototype,
  method: 'write',
  next: { call: 'this.scim.mutate(', target: ScimService.prototype, method: 'mutate' },
};

const deletion = { call: 'this.deletion.set(', target: DataDeletion.prototype, method: 'set' };
const archiveAudit = {
  call: 'this.auditExport(',
  target: DataExports.prototype,
  method: 'auditExport',
};
const requestArchive = {
  call: 'this.exports.request(',
  target: DataExports.prototype,
  method: 'request',
  next: archiveAudit,
};
const linkArchive = {
  call: 'this.exports.link(',
  target: DataExports.prototype,
  method: 'link',
  next: archiveAudit,
};
const accountAudit = {
  call: 'this.audit(',
  target: AgentAccountsService.prototype,
  method: 'audit',
};
const loginAudit = { ...accountAudit, call: 'this.accounts.audit(' };
const loginChangeAudit = {
  call: 'this.auditLogin(',
  target: AgentLoginsService.prototype,
  method: 'auditLogin',
  next: loginAudit,
};
const organizationAccounts = '/api/organizations/:id/agent-accounts';

function delegate(
  receiver: string,
  method: string,
  target: object,
  next?: AuditDelegate,
): AuditDelegate {
  return {
    call: `this.${receiver}.${method}(`,
    target,
    method,
    ...(next === undefined ? {} : { next }),
  };
}

const resourceAudit = {
  call: 'this.writeAudit(',
  target: ResourceRequestsService.prototype,
  method: 'writeAudit',
};

const mergeAudit = {
  call: 'this.auditMerge(',
  target: MergeService.prototype,
  method: 'auditMerge',
};

const delegated = new Map<string, AuditDelegate>([
  [
    'POST /api/sessions/:id/pull-request/merge',
    delegate('merges', 'merge', MergeService.prototype, mergeAudit),
  ],
  [
    'POST /api/runner/sessions/:sessionId/merge',
    delegate('merges', 'runnerMerge', MergeService.prototype, mergeAudit),
  ],
  [
    'PATCH /api/runner/sessions/:sessionId/pull-request',
    delegate('edits', 'runnerEdit', PullRequestEditService.prototype),
  ],
  [
    'POST /api/sessions/:id/merge-requests',
    delegate('merges', 'request', MergeService.prototype, {
      call: 'this.createRequest(',
      target: MergeService.prototype,
      method: 'createRequest',
    }),
  ],
  [
    'POST /api/sessions/:id/merge-requests/:requestId',
    delegate('merges', 'decide', MergeService.prototype),
  ],
  ...[
    'POST /api/organizations/:id/teams',
    'PATCH /api/organizations/:id/teams/:teamId',
    'DELETE /api/organizations/:id/teams/:teamId',
    'PUT /api/organizations/:id/teams/:teamId/members/:userId',
    'DELETE /api/organizations/:id/teams/:teamId/members/:userId',
    'DELETE /api/projects/:id/teams/:teamId',
    'DELETE /api/sessions/:id/teams/:teamId',
  ].map((path): [string, AuditDelegate] => [
    path,
    delegate('teams', 'change', TeamsService.prototype),
  ]),
  ['PUT /api/projects/:id/teams', delegate('teams', 'share', TeamsService.prototype)],
  ['PUT /api/sessions/:id/teams', delegate('teams', 'share', TeamsService.prototype)],
  [
    'POST /api/organizations/:id/kill-switch',
    delegate('killSwitch', 'engage', KillSwitchService.prototype),
  ],
  [
    'DELETE /api/organizations/:id/kill-switch',
    delegate('killSwitch', 'lift', KillSwitchService.prototype),
  ],
  ...(['accept', 'cancel', 'decline'] as const).map((action): [string, AuditDelegate] => [
    `POST /api/sessions/:id/handoff/${action}`,
    { call: 'this.resolve(', target: SessionHandoffController.prototype, method: 'resolve' },
  ]),
  [
    'POST /api/runner/sessions/:sessionId/resources',
    {
      call: 'this.resources.submit(',
      target: ResourceRequestsService.prototype,
      method: 'submit',
      next: resourceAudit,
    },
  ],
  [
    'POST /api/sessions/:id/resource-requests/:requestId',
    {
      call: 'this.resources.decide(',
      target: ResourceRequestsService.prototype,
      method: 'decide',
      next: {
        call: 'this.settle(',
        target: ResourceRequestsService.prototype,
        method: 'settle',
        next: resourceAudit,
      },
    },
  ],

  [
    'GET /api/source-control/github/callback',
    { call: 'this.flow.callback(', target: GitHubAppFlowService.prototype, method: 'callback' },
  ],
  [
    'GET /api/source-control/github/:id/setup',
    { call: 'this.flow.setup(', target: GitHubAppFlowService.prototype, method: 'setup' },
  ],
  [
    'POST /api/auth/saml/:slug/callback',
    { call: 'this.saml.callback(', target: SamlService.prototype, method: 'callback' },
  ],
  ['POST /api/organizations/:id/provisioning/credential', scimCredential],
  ['DELETE /api/organizations/:id/provisioning/credential', scimCredential],
  [
    'PUT /api/organizations/:id/provisioning/allowed-domains',
    {
      call: 'this.scim.setAllowedDomains(',
      target: ScimService.prototype,
      method: 'setAllowedDomains',
    },
  ],
  [
    'PUT /api/organizations/:id/provisioning/role-mappings',
    { call: 'this.scim.setMappings(', target: ScimService.prototype, method: 'setMappings' },
  ],
  ['POST /api/scim/v2/:id/:kind', scimWrite],
  ['PUT /api/scim/v2/:id/:kind/:resourceId', scimWrite],
  ['PATCH /api/scim/v2/:id/:kind/:resourceId', scimWrite],
  ['DELETE /api/scim/v2/:id/:kind/:resourceId', scimWrite],
  ['PUT /api/auth/me/data/deletion', deletion],
  ['DELETE /api/auth/me/data/deletion', deletion],
  [
    'PUT /api/organizations/:id/data/retention',
    { call: 'this.settings.update(', target: LifecycleSettings.prototype, method: 'update' },
  ],
  [
    'PUT /api/settings/data',
    {
      call: 'this.settings.updateInstallation(',
      target: LifecycleSettings.prototype,
      method: 'updateInstallation',
    },
  ],
  ['POST /api/auth/me/data/exports', requestArchive],
  ['POST /api/organizations/:id/data/exports', requestArchive],
  ['POST /api/auth/me/data/exports/:exportId/link', linkArchive],
  ['POST /api/organizations/:id/data/exports/:exportId/link', linkArchive],
  [
    'POST /api/runner/sessions/:sessionId/environment',
    {
      call: 'this.environment.runnerEnvironment(',
      target: EnvironmentService.prototype,
      method: 'runnerEnvironment',
    },
  ],
  [
    'PUT /api/organizations/:id/secrets/:name',
    {
      call: 'this.variables.put(',
      target: OrganizationSecretsService.prototype,
      method: 'put',
      next: {
        call: 'this.change(',
        target: OrganizationSecretsService.prototype,
        method: 'change',
      },
    },
  ],
  [
    'DELETE /api/organizations/:id/secrets/:name',
    {
      call: 'this.variables.remove(',
      target: OrganizationSecretsService.prototype,
      method: 'remove',
      next: {
        call: 'this.change(',
        target: OrganizationSecretsService.prototype,
        method: 'change',
      },
    },
  ],
  [
    'GET /api/auth/me/data/downloads/:exportId',
    {
      call: 'this.exports.download(',
      target: DataExports.prototype,
      method: 'download',
      next: archiveAudit,
    },
  ],
  [
    'PUT /api/organizations/:id/usage/limits/:scope/:scopeId',
    { call: 'this.budgets.update(', target: BudgetsService.prototype, method: 'update' },
  ],
  ...(['sleep', 'wake', 'stop', 'reset'] as const).map(
    (action) =>
      [
        `POST /api/organizations/:id/sandboxes/:sandboxId/${action}`,
        {
          call: 'this.act(',
          target: AdminSandboxesController.prototype,
          method: 'act',
          next: delegate('sandboxes', 'act', AdminSandboxesService.prototype),
        },
      ] as const,
  ),
  [
    'PUT /api/settings/sandboxes',
    delegate('sandboxes', 'saveSettings', AdminSandboxesService.prototype),
  ],
  [
    'POST /api/agent-accounts/logins',
    delegate('logins', 'begin', AgentLoginsService.prototype, loginAudit),
  ],
  [
    'POST /api/agent-accounts/logins/:id/code',
    delegate('logins', 'submitCode', AgentLoginsService.prototype, loginChangeAudit),
  ],
  [
    'POST /api/agent-accounts/logins/:id/cancel',
    delegate('logins', 'cancel', AgentLoginsService.prototype, loginChangeAudit),
  ],
  [
    `POST ${organizationAccounts}`,
    delegate('accounts', 'add', AgentAccountsService.prototype, accountAudit),
  ],
  [
    `POST ${organizationAccounts}/logins`,
    delegate('logins', 'begin', AgentLoginsService.prototype, loginAudit),
  ],
  [
    `PUT ${organizationAccounts}/default`,
    delegate('accounts', 'setDefault', AgentAccountsService.prototype, accountAudit),
  ],
  [
    `PUT ${organizationAccounts}/policy`,
    delegate('accounts', 'setPolicy', AgentAccountsService.prototype, accountAudit),
  ],
  [
    `PATCH ${organizationAccounts}/:accountId`,
    delegate('accounts', 'rename', AgentAccountsService.prototype, accountAudit),
  ],
  [
    `DELETE ${organizationAccounts}/:accountId`,
    delegate('accounts', 'remove', AgentAccountsService.prototype, accountAudit),
  ],
  [
    `PUT ${organizationAccounts}/:accountId/sharing`,
    delegate('accounts', 'setSharing', AgentAccountsService.prototype, accountAudit),
  ],
  [
    'PUT /api/sessions/:id/agent-account',
    delegate('sessions', 'selectAccount', SessionsService.prototype),
  ],
  ['POST /api/projects/:id/memory', delegate('memory', 'create', MemoryService.prototype)],
  [
    'PATCH /api/projects/:id/memory/:entryId',
    delegate('memory', 'update', MemoryService.prototype),
  ],
  [
    'DELETE /api/projects/:id/memory/:entryId',
    delegate('memory', 'remove', MemoryService.prototype),
  ],
  ['PUT /api/projects/:id/memory/settings', delegate('memory', 'setMode', MemoryService.prototype)],
  [
    'PUT /api/organizations/:id/memory/policy',
    delegate('memory', 'setPolicy', MemoryService.prototype),
  ],
  ['POST /api/organizations/:id/context', delegate('context', 'create', ContextService.prototype)],
  [
    'PUT /api/organizations/:id/context/:documentId',
    delegate('context', 'update', ContextService.prototype),
  ],
  [
    'DELETE /api/organizations/:id/context/:documentId',
    delegate('context', 'remove', ContextService.prototype),
  ],
  [
    'POST /api/organizations/:id/context/:documentId/restore',
    delegate('context', 'restore', ContextService.prototype),
  ],
  [
    'POST /api/runner/sessions/:sessionId/memory',
    delegate('memory', 'runnerRequest', MemoryService.prototype),
  ],
]);

function writesAudit(handler: unknown): boolean {
  return (
    typeof handler === 'function' &&
    (/\.audit\.(?:audited|record|recordIn)\(/.test(String(handler)) ||
      /\binsertAuditEvent\s*\)?\s*\(/.test(String(handler)))
  );
}

function writesDelegatedAudit(handler: unknown, delegate: AuditDelegate): boolean {
  if (typeof handler !== 'function' || !String(handler).includes(delegate.call)) return false;
  const next: unknown = Object.getOwnPropertyDescriptor(delegate.target, delegate.method)?.value;
  return delegate.next === undefined
    ? writesAudit(next)
    : writesDelegatedAudit(next, delegate.next);
}

function metadataPaths(value: string | string[]): string[] {
  return Array.isArray(value) ? value : [value];
}

/**
 * Asserts every registered mutating controller handler writes an audit event
 * or has a specific rationale for omitting one. Uses actual handler bodies
 * so removing a writer also fails, even when the route still exists.
 *
 * @param modules - The application’s live Nest module container.
 */
export function expectAuditRouteParity(modules: ModulesContainer): void {
  const routes = new Set<string>();
  const missing: string[] = [];
  for (const { controllers } of modules.values()) {
    for (const { metatype } of controllers.values()) {
      if (metatype === null) continue;
      const base = metadataPaths(Reflect.getMetadata(PATH_METADATA, metatype) as string | string[]);
      const prototype = (metatype as { prototype: Record<string, unknown> }).prototype;
      for (const name of Object.getOwnPropertyNames(prototype)) {
        const handler = prototype[name];
        if (typeof handler !== 'function') continue;
        const method = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined;
        if (method === undefined) continue;
        const sub = metadataPaths(Reflect.getMetadata(PATH_METADATA, handler) as string | string[]);
        for (const prefix of base) {
          for (const path of sub) {
            const fullPath =
              '/' +
              [prefix, path]
                .map((part) => part.replace(/^\/+|\/+$/g, ''))
                .filter(Boolean)
                .join('/');
            if (method === RequestMethod.GET && !stateChangingGets.has(fullPath)) continue;
            const key = `${RequestMethod[method]} ${fullPath}`;
            routes.add(key);
            const delegate = delegated.get(key);
            const audited =
              writesAudit(handler) ||
              (/\bauditPermissionAnswer\s*\)?\s*\(/.test(String(handler)) &&
                /\baudit\.audited\(/.test(String(auditPermissionAnswer))) ||
              (delegate !== undefined && writesDelegatedAudit(handler, delegate));
            if (audited === Object.hasOwn(exceptions, key)) {
              missing.push(
                `${key} (${audited ? 'remove stale exception' : 'missing audit or exception'})`,
              );
            }
          }
        }
      }
    }
  }
  expect(missing.sort()).toEqual([]);
  expect(
    [
      ...Object.keys(exceptions),
      ...delegated.keys(),
      ...[...stateChangingGets].map((path) => `GET ${path}`),
    ].filter((route) => !routes.has(route)),
  ).toEqual([]);
}
